#!/usr/bin/env node
'use strict';
//
// ログインの期限まわりを、**iPhone の実機で目で見て確かめる**ための稽古場。
//
//   node bin/auth_rehearsal.js            切れている状態で開く（既定）
//   node bin/auth_rehearsal.js soon       「もうすぐ切れます」の状態で開く
//   node bin/auth_rehearsal.js ok         ふだんの状態（帯は出ない）
//   node bin/auth_rehearsal.js expired --iphone   iPhone から開けるようにする
//
// なぜ要るか:
//   本物の帯が出るのは 2026-10-03 01:32 の24時間前から。それまで「出るはず」の
//   見た目を一度も見られない。ここは**画面（public/index.html）はそのまま本物**で、
//   中身だけ架空にした場所＝帯もシートも本物のコードが描く。
//
// ⚠️ 触らないもの: tmux・キーチェーン・ntfy・本番のサーバー（8787）。
//    席は架空、画面の文字も架空。通知は送らず「送るはずだった文面」を画面に出す。
//    別のポートで動くので、iPhone に残る下書きや写し（localStorage）も別扱いになる。
//

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');
const AUTH = require('../lib/auth');
const { createRelogin } = require('../lib/relogin');

const ROOT = path.join(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT, 'public');
const FIX = path.join(__dirname, 'fixtures');
const PORT = Number(process.env.REHEARSAL_PORT || 8790);
const TOKEN = crypto.randomBytes(12).toString('hex');
const SOCK = path.join(process.env.HOME, '.tsumiki-remote', 'tailscaled.sock');
const TS = '/opt/homebrew/bin/tailscale';

const argv = process.argv.slice(2);
const CASE = argv.find((a) => !a.startsWith('-')) || 'expired';
const IPHONE = argv.includes('--iphone');
if (!['expired', 'soon', 'ok'].includes(CASE)) {
  console.error('使える場面: expired / soon / ok');
  process.exit(2);
}

// ------------------------------------------------------------ 架空のログイン状態
//
// 本物のキーチェーンは読まない。**もし** こういう鍵が入っていたら、で作る＝
// 判断そのもの（lib/auth.js）は本番と同じ道を通る
const now = Date.now();
const FAKE_KEYCHAIN = {
  expired: { accessToken: '', refreshToken: '', expiresAt: 0, refreshTokenExpiresAt: 0 },
  soon: { accessToken: 'a', refreshToken: 'r', expiresAt: now + 3 * 3600e3,
    refreshTokenExpiresAt: now + 5 * 3600e3 },
  ok: { accessToken: 'a', refreshToken: 'r', expiresAt: now + 3600e3,
    refreshTokenExpiresAt: now + 28 * 86400e3 },
}[CASE];
let AUTH_STATE = AUTH.stateOf(FAKE_KEYCHAIN, now);

const FAKE_KEYCHAIN_OK = { accessToken: 'a', refreshToken: 'r', expiresAt: now + 3600e3,
  refreshTokenExpiresAt: now + 28 * 86400e3 };

// ---------------------------------------------------------------- 架空の席2つ
const SEATS = [
  { name: 'renshu1', window: '0', status: 'busy', quietMs: 0, kind: 'claude',
    command: 'claude', title: '稽古用の席', label: '', auto: 'renshu1',
    model: 'opus', preview: '' },
  { name: 'renshu2', window: '0', status: 'idle', quietMs: 60000, kind: 'shell',
    command: 'zsh', title: '稽古用のシェル', label: '', auto: 'renshu2',
    model: '', preview: '' },
];

const IDLE_SCREEN = [
  '  これは稽古場です。tmux にも本物のログインにも触っていません。',
  '',
  '  帯（上のオレンジ／赤）を押すか、⋯ →「Claude にログインし直す」で',
  '  ログインのシートが開きます。',
  '',
  '❯ ',
].join('\n');

const MENU_SCREEN = [
  '  Login', '',
  '  Select login method:', '',
  '  ❯ 1. Claude account with subscription · Pro, Max, Team, or Enterprise',
  '    2. Anthropic Console account · API usage billing', '',
  '  Esc to cancel',
].join('\n');

const URL_SCREEN = fs.readFileSync(path.join(FIX, 'login画面_51桁.txt'), 'utf8');

// コードを貼ったあとの画面（2026-10-28 の実機のスクショから。名前は架空）
const DONE_SCREEN = [
  '  Login', '',
  '  Logged in as someone@example.com',
  '  Login successful. Press Enter to continue…',
].join('\n');

let phase = 'idle';        // idle → menu → url → done → idle（Enter で戻る）
function screen() {
  return phase === 'done' ? DONE_SCREEN : phase === 'url' ? URL_SCREEN
    : phase === 'menu' ? MENU_SCREEN : IDLE_SCREEN;
}

function say(s) { console.log('  ' + s); }

// ------------------------------------------------------------------- 返しかた
function json(res, code, body) {
  const b = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store', 'content-length': b.length });
  res.end(b);
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };

function readBody(req) {
  return new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; if (b.length > 200000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(b || '{}')); } catch (e) { resolve({}); } });
  });
}

// 本番と同じ部品（lib/relogin.js）に、架空の claude をつなぐ。good で始まるコードだけ通る
const relogin = createRelogin({ bin: process.execPath, args: [path.join(FIX, 'fake_claude.js')],
  env: { FAKE_MS: '1200' }, log: (s) => say('→ ' + s),
  onDone() {
    AUTH_STATE = Object.assign(AUTH.stateOf(FAKE_KEYCHAIN_OK, Date.now()), { renewedAt: Date.now(), renewedBy: 'login' });
  } });
process.on('exit', () => relogin.cancel());

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;

  if (!p.startsWith('/api/')) {
    // ⚠️ sw.js は配らない。稽古場の画面を iPhone に住み着かせない
    if (p === '/sw.js') { res.writeHead(404); return res.end('稽古場では使いません'); }
    const rel = p === '/' ? 'index.html' : p.replace(/^\/+/, '');
    const file = path.join(PUBLIC_DIR, rel);
    if (!file.startsWith(PUBLIC_DIR + path.sep)) { res.writeHead(403); return res.end(); }
    let buf;
    try { buf = fs.readFileSync(file); } catch (e) { res.writeHead(404); return res.end('ありません'); }
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream',
      'cache-control': 'no-store' });
    return res.end(buf);
  }

  const tok = req.headers['x-token'] || url.searchParams.get('t');
  if (tok !== TOKEN) return json(res, 401, { error: 'unauthorized' });

  if (p === '/api/state') {
    return json(res, 200, {
      sessions: SEATS,
      usage: { session: { used: 34, resetsAt: new Date(now + 2 * 3600e3).toISOString() },
        week: { used: 61, resetsAt: new Date(now + 3 * 86400e3).toISOString() },
        ageMs: 30000, stale: false },
      usageWait: null,
      battery: { pct: 78, ac: true, charging: false, remainMin: 0 },
      auth: AUTH_STATE,
      version: 'rehearsal-' + CASE, now: Date.now(),
    });
  }

  if (p === '/api/pane') {
    return json(res, 200, { name: url.searchParams.get('name') || 'renshu1',
      text: screen(), status: phase === 'idle' ? 'busy' : 'waiting', quietMs: 0 });
  }

  if (p === '/api/relogin') {
    if (req.method === 'GET') return json(res, 200, relogin.view());
    const b = await readBody(req);
    if (b.action === 'start') return json(res, 200, relogin.start());
    if (b.action === 'restart') return json(res, 200, relogin.restart());
    const r = relogin.submit(b.code);
    return r.ok ? json(res, 200, relogin.view()) : json(res, 409, { error: r.error });
  }

  if (p === '/api/login' && req.method === 'POST') {
    phase = 'menu';
    say('→ /login を打った（架空）。ログイン方法の画面を出しました');
    // 押さなくても進むようにしておく＝iPhone の指1本でも最後まで見られる
    setTimeout(() => { if (phase === 'menu') { phase = 'url'; say('→ URLの画面に進みました（自動）'); } }, 8000);
    return json(res, 200, { ok: true });
  }

  if (p === '/api/loginurl') {
    // 本番と同じ判断（lib/auth.js）で、通った画面なら「Enter を押した」ことにする
    if (AUTH.loginDone(screen())) {
      phase = 'idle';
      AUTH_STATE = Object.assign(AUTH.stateOf(FAKE_KEYCHAIN_OK, Date.now()),
        { renewedAt: Date.now(), renewedBy: 'login' });
      say('→ 通った画面で Enter を押した（架空）。帯は緑になるはず');
      return json(res, 200, { url: null, done: true, paste: false, auth: AUTH_STATE });
    }
    const u = AUTH.findLoginUrl(screen());
    if (u) say('→ URLを1本に戻して返しました（' + u.length + '文字）');
    return json(res, 200, { url: u, done: false, paste: AUTH.pasteOpen(screen()), auth: AUTH_STATE });
  }

  if (p === '/api/send' && req.method === 'POST') {
    const b = await readBody(req);
    const t = String(b.text || '');
    if (phase === 'menu' && t.trim() === '1') { phase = 'url'; say('→ 1 が押されたので URL の画面へ'); }
    else if (phase === 'url' && t.trim()) { phase = 'done'; say('→ コードが貼られた（' + t.length + '文字・中身は出さない）。通った画面へ'); }
    else say('→ 送られてきました（' + t.length + '文字）。架空なのでどこにも届きません');
    return json(res, 200, { ok: true });
  }

  // 残りは黙って「はい」と言うだけ（押しても何も起きないのが正しい）
  if (p === '/api/key' || p === '/api/pause' || p === '/api/rename'
      || p === '/api/kill' || p === '/api/killmany' || p === '/api/displaysleep') {
    return json(res, 200, { ok: true });
  }
  if (p === '/api/files') return json(res, 200, { items: [], dirs: [], dir: '' });
  return json(res, 404, { error: 'not found' });
});

// ------------------------------------------------------------------ iPhone用
let tsChild = null;
let iphoneHelloT = null;   // 起動1.2秒後の案内。すぐ Ctrl-C したら片付けの最中に走らないよう消す
// tailscale への問い合わせは同期＝固まると Node ごと止まり Ctrl-C も効かなくなる。2秒で打ち切る（反証役）
const TS_OPT = { encoding: 'utf8', timeout: 2000, killSignal: 'SIGKILL' };
function serveStatusHas8787() {
  try {
    const out = execFileSync(TS, ['--socket=' + SOCK, 'serve', 'status'], TS_OPT);
    return out.includes('127.0.0.1:8787');
  } catch (e) { return null; }   // 分からなかった
}

// 終わるときの片付け（Ctrl-C・kill・ターミナルを閉じた・落ちた）。
// iPhone への通り道（tailscale serve の子）が無ければその場で終わる
// （前は何もせず return していた＝合図を握りつぶして止まらず、ポートを持ったまま残った・2026-11-30）。
// 子があれば止めて、**子が終わってから**本番の通り道（/ → 8787）が無事か確かめて終わる。
// 子が3秒で終わらなければ SIGKILL で落としてから確かめる（孤児にしない）。
// 片付けている間の2回目の合図は無視する（確認を飛ばさない。問い合わせは2秒で打ち切るので必ず終わる）
let stopping = false;
function shutdown(code) {
  if (stopping) return;
  stopping = true;
  clearTimeout(iphoneHelloT);
  const child = tsChild;
  tsChild = null;
  if (!child || child.exitCode !== null || child.signalCode !== null) process.exit(code || 0);
  let checked = false;
  const check = () => {
    if (checked) return;
    checked = true;
    clearTimeout(hard);
    // ⚠️ 本番の通り道（/ → 8787）を巻き添えにしていないか、必ず見て帰る
    const ok = serveStatusHas8787();
    if (ok === false) {
      console.log('\n⚠️ 本番の通り道が消えています。戻してください:');
      console.log(`   ${TS} --socket=${SOCK} serve --bg --http=80 http://127.0.0.1:8787`);
    } else if (ok) {
      console.log('\n本番の通り道（/ → 8787）は無事です');
    } else {
      console.log('\n本番の通り道が無事か確かめられませんでした（tailscale serve status を見てください）');
    }
    process.exit(code || 0);
  };
  const hard = setTimeout(() => {
    try { child.kill('SIGKILL'); } catch (e) {}
    setTimeout(check, 300);
  }, 3000);
  child.once('exit', check);
  child.kill('SIGINT');
}

// 前の稽古場が残っていると、素の node は英語の山を吐いて止まる。
// 出先で読むものではないが、次に開く人（自分）が困るので一言で言う
server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    console.error(`\nポート ${PORT} は、まだ前の稽古場が使っています。`);
    console.error(`止めかた: kill $(lsof -ti tcp:${PORT})`);
    console.error(`別のポートで開くなら: REHEARSAL_PORT=8791 node bin/auth_rehearsal.js ${CASE}`);
    process.exit(2);
  }
  shutdown(1);   // 想定外のサーバーの失敗でも、iPhone への通り道を片付けてから終わる
});

server.listen(PORT, '127.0.0.1', () => {
  const local = `http://127.0.0.1:${PORT}/?t=${TOKEN}`;
  console.log(`\n■ ログインの稽古場（${CASE}）`);
  say('帯の状態: ' + AUTH_STATE.state
    + (AUTH_STATE.deadline ? '／切れる時刻: ' + AUTH.whenText(AUTH_STATE.deadline) : ''));
  const t = AUTH.notifyText(AUTH_STATE.state, AUTH_STATE.deadline);
  if (t) {
    say('この状態で iPhone に出るはずの通知（ここでは送りません）:');
    say('  ' + t.title + ' / ' + t.body);
    say('  いまの時刻だと ' + (AUTH.quiet() ? '鳴らさない時間帯（22〜8時）です' : '鳴らす時間帯です'));
  }
  console.log('\n  Mac で見る: ' + local);
  if (IPHONE) {
    const before = serveStatusHas8787();
    tsChild = spawn(TS, ['--socket=' + SOCK, 'serve', '--http=' + PORT, 'http://127.0.0.1:' + PORT],
      { stdio: 'ignore' });
    tsChild.on('error', () => { console.log('  （tailscale serve を動かせませんでした）'); tsChild = null; });
    iphoneHelloT = setTimeout(() => {
      if (stopping) return;
      let host = '';
      try {
        host = execFileSync(TS, ['--socket=' + SOCK, 'status', '--json'], TS_OPT);
        host = JSON.parse(host).Self.DNSName.replace(/\.$/, '');
      } catch (e) { host = ''; }
      if (host) console.log('  iPhone で見る: http://' + host + ':' + PORT + '/?t=' + TOKEN);
      if (before && serveStatusHas8787() === false) {
        console.log('  ⚠️ 本番の通り道が消えました。Ctrl-C で止めれば戻ります');
      }
      console.log('\n  Ctrl-C で片付けます（iPhone への通り道も一緒に閉じます）');
    }, 1200);
  } else {
    console.log('\n  iPhone からも見たいときは --iphone を付けて動かしてください');
    console.log('  Ctrl-C で終わります');
  }
});

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.on('SIGHUP', () => shutdown(0));   // ターミナルを閉じた
process.on('uncaughtException', (e) => {   // 落ちても通り道を残さない
  console.error(e);
  shutdown(1);
});
