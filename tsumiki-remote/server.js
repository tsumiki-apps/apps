#!/usr/bin/env node
'use strict';

// つみきリモート — Mac の tmux セッションをスマホから見て指示するための小さなサーバー。
// 依存パッケージなし（Node 標準ライブラリだけ）。tmux にコマンドを投げているだけ。

const http = require('http');
const fs = require('fs');
const fsp = require('fs/promises');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { execFile } = require('child_process');
const AUTH = require('./lib/auth');
const LOCK = require('./lib/lockgate');

const PORT = Number(process.env.TSUMIKI_REMOTE_PORT || 8787);
const HOST = process.env.TSUMIKI_REMOTE_HOST || '127.0.0.1';
// 試験のときは TSUMIKI_REMOTE_CONF で別の置き場にできる（token・usage.json・メモ・枠の記録・
// ステータス行の写し・auth.json・made.jsonl などを、試験のサーバーが本番のものに書かないため・2026-10-22）。
// ⚠️ **全部ではない**：lib/lockgate.js の置き場（passkeys など）は TSUMIKI_PASSKEY_FILE /
//    TSUMIKI_LOCK_KEY_FILE で、MOVED_FILE（moved.json）は本番のまま（読むだけ）。試験では別に指定すること
const CONF_DIR = process.env.TSUMIKI_REMOTE_CONF || path.join(os.homedir(), '.tsumiki-remote');
const TOKEN_FILE = path.join(CONF_DIR, 'token');
const PUBLIC_DIR = path.join(__dirname, 'public');

const TMUX = [process.env.TMUX_BIN, '/opt/homebrew/bin/tmux', '/usr/local/bin/tmux', '/usr/bin/tmux']
  .filter(Boolean)
  .find((p) => fs.existsSync(p)) || 'tmux';

// ---------------------------------------------------------------- トークン

fs.mkdirSync(CONF_DIR, { recursive: true, mode: 0o700 });
// 設定フォルダと中のファイルの権限を締める（追加のみ・冪等・中身は読まない／変えない）。
// フォルダ 0700・ファイル 0600。launchd が作る server.log などは 0644 で来るので、起動のたびに締め直す。
// 入れ子（status/・uploads/・thumbs/）も同じ。シンボリックリンクは辿らない（lstat）
let tightenFailed = 0;
function tightenPerms(dir, depth) {
  try { fs.chmodSync(dir, 0o700); } catch (e) { tightenFailed++; return; }
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { return; }
  for (const n of names) {
    const f = path.join(dir, n);
    try {
      const st = fs.lstatSync(f);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) { if (depth < 3) tightenPerms(f, depth + 1); }
      else if (st.isFile() && (st.mode & 0o077)) fs.chmodSync(f, (st.mode & 0o100) ? 0o700 : 0o600);   // 実行ビットは残す
    } catch (e) { tightenFailed++; }
  }
}
// 歯止め：既定の置き場か、もう token がある置き場（＝前に起動したことがある）だけ締める。
// 試験で TSUMIKI_REMOTE_CONF を /tmp や $HOME のような広い場所に向けても、よそのファイルを締めない
if (!process.env.TSUMIKI_REMOTE_CONF || fs.existsSync(TOKEN_FILE) || fs.readdirSync(CONF_DIR).length === 0) tightenPerms(CONF_DIR, 0);
if (tightenFailed) console.log(`!! 設定フォルダの権限を締められなかった：${tightenFailed}件`);
if (!fs.existsSync(TOKEN_FILE)) {
  fs.writeFileSync(TOKEN_FILE, crypto.randomBytes(24).toString('hex'), { mode: 0o600 });
}
const TOKEN = fs.readFileSync(TOKEN_FILE, 'utf8').trim();

// つみきリモートから起動する Claude Code のコマンド。
// 環境変数で上書きできる（普通の権限確認つきに戻したいときは
// TSUMIKI_CLAUDE_CMD=claude を LaunchAgent に足す）。
const CLAUDE_CMD = process.env.TSUMIKI_CLAUDE_CMD || 'claude --permission-mode bypassPermissions';

// ＋Claude で選べるモデル。画面から来た文字はそのままシェルの行に混ぜるので、
// ここに書いてあるものだけを通す（自由な文字を許すとコマンドを継ぎ足せてしまう）。
// 'default' ＝ Claude Code のおすすめ（Opus 5・1M 文脈）。
// 起動時の --model はその席だけに効き、Mac 側の既定は書き換えない（2026-08-13 実機確認）
const MODELS = ['default', 'opus', 'fable', 'sonnet', 'haiku'];

// ---------------------------------------------------------------- 版（バージョン）
//
// スマホの「ホーム画面アプリ」は一度開くと開きっぱなしになる。Mac 側でアプリを
// 直しても、開いたままの画面は古いままなので、押したボタンが古い動きをする
// （2026-08-11：削除済みの /api/kill を呼び続けて「押しても何も起きない」になった）。
// 中身のハッシュを「版」として配り、変わったらブラウザ側で読み込み直させる。
//
// ⚠️ 版に server.js を混ぜないこと（2026-08-12）。server.js を保存した瞬間に
// 版が変わるが、動いているサーバーは再起動するまで古いままなので、その読み直しは
// 何も新しくならない＝ムダに画面が切り替わるだけ。サーバー側の変更が実際に効くのは
// 再起動したときなので、そのタイミング＝起動ごとの通し番号（BOOT）を版に混ぜる。
// これで「画面のファイルが変わった」か「サーバーが入れ替わった」ときだけ読み直す。
const BOOT = crypto.randomBytes(3).toString('hex');
const VER_FILES = [path.join(PUBLIC_DIR, 'index.html'), path.join(PUBLIC_DIR, 'sw.js')];
let verCache = { key: null, value: '0' };

function currentVersion() {
  let key = '';
  for (const f of VER_FILES) {
    try { const st = fs.statSync(f); key += `${st.mtimeMs}:${st.size}|`; }
    catch (e) { key += 'x|'; }
  }
  if (key !== verCache.key) {
    const h = crypto.createHash('sha1');
    for (const f of VER_FILES) { try { h.update(fs.readFileSync(f)); } catch (e) {} }
    verCache = { key, value: BOOT + '-' + h.digest('hex').slice(0, 8) };
  }
  return verCache.value;
}

// ------------------------------------------------------------ Claude の残量
//
// Claude Code の `/usage` が使っているのと同じ口に、キーチェーンにある
// ログイン情報で問い合わせて「5時間枠」と「週枠」をどれだけ使ったかを取る。
//
// ⚠️ これは公開仕様ではない（いつ形が変わってもおかしくない）。だから
// 取れなかったら黙って諦める＝スマホ側は残量バーが消えるだけで、他は普通に動く。
//
// スマホは1.5秒ごとに状態を聞きに来る。それをそのまま外へ投げると叩きすぎで
// 弾かれるので、ここで60秒ためておき、/api/state にはその写しを乗せる。
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
// ⚠️ 60秒ごとに取りにいって**叩きすぎで止められた**（2026-08-31）。
// 経緯：キーチェーンのトークンが切れて 401 が数回 → そのまま1分ごとに叩き続けたら
// 429（rate_limit_error）に変わり、以後 2243回連続で429＝**37時間バーが消えたまま**。
// 相手は `retry-after` で「何秒待て」と言ってくるのに、それを無視して叩き直すので
// 待ち時間が延び続け、自力では二度と戻らない状態になっていた。
//
// ⚠️ それでも「?」が出っぱなしだった（2026-09-03）。ログを読むと、
//   つみきリモート: http://…   ← サーバー再起動
//   usage 429 → 2680秒待つ     ← その直後にいきなり429
// が何度も並んでいた。**再起動で全部忘れる**のが本体：
//   ①前の値を忘れる → 開いた瞬間から「?」
//   ②「待て」と言われた時刻も忘れる → ペナルティ中なのに叩き直す → また1時間止まる
//   ③5分おき＝1時間に12回。同じ枠を claude 本体も食うので、そもそも多い
// 直しかた＝①覚え書きをディスクに置いて再起動をまたぐ ②ふだんの間隔を10分にして
// 1時間6回で頭打ちにする ③取れない間も前の値を出し続け、古いときは「古い」と断る。
const USAGE_TTL = 10 * 60 * 1000;    // これより新しければ取り直さない
const USAGE_KEEP = 12 * 3600 * 1000; // 取れなくなっても、これだけは前の値を出す
const USAGE_STALE = 15 * 60 * 1000;  // これを超えたら「少し前の値」と断って薄くする
const USAGE_MAX_PER_HOUR = 6;        // 1時間にこれ以上は叩かない（429を招かないための蓋）
const USAGE_FILE = path.join(CONF_DIR, 'usage.json');
const USAGE_OFF = process.env.TSUMIKI_USAGE_OFF === '1';   // 試験用の止め（README 試験の節）

let usageCache = { at: 0, value: null };
let usageFetching = null;
let usageRetryAt = 0;               // この時刻までは取りにいかない（相手に言われた待ち時間）
let usageFails = 0;                 // 連続して失敗した回数（倍々で待つのに使う）
let usageLastStatus = 0;            // 直前の失敗の中身（429＝叩きすぎ／401＝期限切れ／0＝通信）
let usageStamps = [];               // 直近1時間に叩いた時刻（叩きすぎの蓋に使う）
let usageSrc = 'oauth';             // いまの値の出どころ（status／vibe／oauth・下の「ステータス行の写し」）

// 覚え書き。**再起動をまたいで残すのがこのファイルの全部の目的**なので、
// 値だけでなく「いつまで待てと言われているか」も一緒に残す。
// 残さないと、再起動のたびにペナルティ中の相手を叩き直して自分で延長してしまう。
function usageLoad() {
  try {
    const o = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8'));
    if (o && typeof o.at === 'number' && o.value) usageCache = { at: o.at, value: o.value };
    if (typeof o.retryAt === 'number') usageRetryAt = o.retryAt;
    if (typeof o.fails === 'number') usageFails = o.fails;
    if (typeof o.lastStatus === 'number') usageLastStatus = o.lastStatus;
    if (Array.isArray(o.stamps)) usageStamps = o.stamps.filter((t) => typeof t === 'number');
    if (typeof o.src === 'string') usageSrc = o.src;
  } catch (e) { /* 無ければ無いでよい（初回・壊れていたときは白紙から） */ }
}
function usageSave() {
  try {
    const tmp = USAGE_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({
      at: usageCache.at, value: usageCache.value, retryAt: usageRetryAt,
      fails: usageFails, lastStatus: usageLastStatus, stamps: usageStamps, src: usageSrc,
    }), { mode: 0o600 });
    fs.renameSync(tmp, USAGE_FILE);  // 書きかけを読ませない
  } catch (e) { /* 残せなくても動きは変わらない（次回また取りにいくだけ） */ }
}
usageLoad();

// 失敗したときの待ち時間を決めて記録する。ms を返す（ログ用）
function usageBackoff(status, retryAfter) {
  let wait;
  if (status === 429) {
    // 相手が秒数をくれたらそれに従う（+5秒の余裕）。くれなければ15分
    const ra = parseInt(retryAfter || '', 10);
    wait = ((Number.isFinite(ra) && ra > 0 ? Math.min(ra, 6 * 3600) : 900) + 5) * 1000;
  } else {
    // 401（トークン切れ）や通信の失敗。10分 → 20 → 40 …最大60分。
    // ここを1分で叩き続けたのが、そもそも429を招いた原因
    usageFails++;
    wait = Math.min(60 * 60 * 1000, USAGE_TTL * Math.pow(2, Math.min(4, usageFails - 1)));
  }
  usageRetryAt = Date.now() + wait;
  return wait;
}

// キーチェーンの中身を読むだけ。書き戻しはしない
// （自前で更新すると Claude Code 側のログインを壊しかねない）。
// ⚠️ 返すのは claudeAiOauth の丸ごと。鍵そのものはここから外へ出さない
//    （/api/state に乗せるのは「いつ切れるか」だけ。値は絶対に乗せない）。
function keychainRead() {
  if (USAGE_OFF) return Promise.resolve(null);   // 試験：本物のキーチェーンに触れない
  return new Promise((resolve) => {
    execFile('/usr/bin/security',
      ['find-generic-password', '-s', 'Claude Code-credentials', '-w'],
      { timeout: 5000 },
      (err, stdout) => {
        if (err) return resolve(null);
        try {
          const o = JSON.parse(stdout);
          resolve((o && o.claudeAiOauth) || null);
        } catch (e) { resolve(null); }
      });
  });
}

async function keychainToken() {
  const o = await keychainRead();
  const t = o && o.accessToken;
  return typeof t === 'string' && t ? t : null;
}

// {utilization, resets_at} → {used, resetsAt}。数字が入っていなければ null。
function usageBucket(b) {
  if (!b || typeof b.utilization !== 'number' || !isFinite(b.utilization)) return null;
  return {
    used: Math.max(0, Math.min(100, Math.round(b.utilization))),
    resetsAt: typeof b.resets_at === 'string' ? b.resets_at : null,
  };
}

async function fetchUsage() {
  if (USAGE_OFF) return null;
  const token = await keychainToken();
  if (!token) {
    // 鍵が読めない（ログインしていない・キーチェーンが閉じている）。
    // ここで待たずに戻ると、1.5秒ごとの巡回のたびに security を起こし続けることになる
    // ＝残量を見るためだけに電池を削る。失敗と同じ扱いで倍々に待つ。
    usageLastStatus = 401;
    const wait = usageBackoff(0, null);
    console.log(`usage 鍵が読めない → ${Math.round(wait / 1000)}秒待つ`);
    return null;
  }
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), 8000);
  try {
    const r = await fetch(USAGE_URL, {
      headers: {
        authorization: 'Bearer ' + token,
        'anthropic-beta': 'oauth-2025-04-20',
        'user-agent': 'tsumiki-remote',
      },
      signal: ctl.signal,
    });
    if (!r.ok) {
      usageLastStatus = r.status;
      const wait = usageBackoff(r.status, r.headers.get('retry-after'));
      console.log(`usage ${r.status} → ${Math.round(wait / 1000)}秒待つ`);
      return null;
    }
    const d = await r.json();
    const session = usageBucket(d.five_hour);
    const week = usageBucket(d.seven_day);
    if (!session && !week) return null;
    // 直っときだけ言う（毎回言うとログが1時間に6行たまる）。
    // 「いつから見えるようになったか」がログで追えないと、次に消えたとき困る
    if (usageFails || usageLastStatus) console.log('usage 取れた（元通り）');
    usageFails = 0;
    usageRetryAt = 0;
    usageLastStatus = 0;
    return { session, week };
  } catch (e) {
    usageLastStatus = 0;
    const wait = usageBackoff(0, null);
    console.log('usage ' + String(e && e.message).slice(0, 80)
      + ` → ${Math.round(wait / 1000)}秒待つ`);
    return null;
  } finally {
    clearTimeout(to);
  }
}

// その枠のリセット時刻を過ぎたか。過ぎていれば、持っている数字はもう別の枠の話
function usageExpired(b) {
  const t = b && b.resetsAt ? Date.parse(b.resetsAt) : NaN;
  return isFinite(t) && t <= Date.now();
}

// 取り直したいか（古い／枠が入れ替わった／まだ一度も取れていない）
function usageDue() {
  const v = usageCache.value;
  if (!v) return true;
  if (usageExpired(v.session) || usageExpired(v.week)) return true;
  return Date.now() - usageCache.at > USAGE_TTL;
}

// 取りにいってよいか。**429を招かないための蓋**で、ここが今回の肝。
function usageMayFetch() {
  // 試験用：TSUMIKI_USAGE_OFF=1 なら本物の残量の口（キーチェーン・api.anthropic.com）に一切触れない
  if (USAGE_OFF) return false;
  const now = Date.now();
  if (now < usageRetryAt) return false;      // 相手に「まだ来るな」と言われている
  usageStamps = usageStamps.filter((t) => now - t < 3600 * 1000);
  // 枠が入れ替わった直後だけは、回数を使い切っていても1回通す
  // （ここで取れないと「リセットされたのに古い数字のまま」がいちばん長く続く）
  const v = usageCache.value;
  const rolled = !!v && (usageExpired(v.session) || usageExpired(v.week));
  return usageStamps.length < USAGE_MAX_PER_HOUR || rolled;
}

// ------------------------------------- ステータス行の写し（席ごと・2026-10-22）
//
// なぜ要るか：上の oauth の口は **429 で断られることが多い**。~/.tsumiki-remote/server.log を
// 数えると 429 が 92回・「取れた（元通り）」が 62回＝棒が1時間近く古いのが普通だった。
//
// Claude Code は、ステータス行のコマンドに標準入力で JSON を渡している。そこに
//   rate_limits.five_hour / seven_day の used_percentage・resets_at（Unix 秒）
//   context_window（その席の文脈の大きさ）・prompt_cache（キャッシュが冷めた時刻）
// が入っている。**応答ヘッダー由来＝追加の問い合わせが1本も要らない**（本体 2.1.308 の説明文で確認）。
// hooks/statusline-tap.js がそれを ~/.tsumiki-remote/status/<席>.json に写し、ここで読む。
//
// ・残量：15分以内に書かれた写しに rate_limits があれば**それを使い、oauth の口は叩かない**。
//   無いとき（どの席も15分動いていない・包みを入れていない）だけ、今までの取り方に戻る。
// ・Vibe Island も同じ値を ~/.vibe-island/cache/rl.json に置いている（同じステータス行から）。
//   包みを入れる前でも使えるよう、写しが無いときの2番手にする（形が変わったら黙って使わない）。
const STATUS_DIR = process.env.TSUMIKI_STATUS_DIR || path.join(CONF_DIR, 'status');
const VIBE_RL_FILE = process.env.TSUMIKI_VIBE_RL !== undefined ? process.env.TSUMIKI_VIBE_RL
  : path.join(os.homedir(), '.vibe-island', 'cache', 'rl.json');
const STATUS_FRESH = 15 * 60 * 1000;      // これより新しい写しの rate_limits だけを信じる
const STATUS_TTL = 2000;                  // 写しの読み直しは2秒に1回（巡回は1.5秒）
const STATUS_PRUNE = 7 * 24 * 3600 * 1000; // 1週間書かれていない写しは捨てる（畳んだ席のぶん）
const STATUS_NAME_RE = /^(pane|sid)-[A-Za-z0-9_.-]+\.json$/;
let statusCache = { at: 0, byName: new Map(), files: new Map() };

function statusRead() {
  const now = Date.now();
  if (now - statusCache.at < STATUS_TTL) return statusCache;
  const files = new Map();
  const byName = new Map();
  let names = [];
  try { names = fs.readdirSync(STATUS_DIR); } catch (e) { names = []; }
  for (const n of names) {
    // 包みが rename の前に打ち切られると `<名>.json.<pid>.tmp` が残る。10分たったものは捨てる
    if (/\.tmp$/.test(n) && /^(pane|sid)-/.test(n)) {
      const tf = path.join(STATUS_DIR, n);
      try { if (now - fs.statSync(tf).mtimeMs > 10 * 60 * 1000) fs.unlinkSync(tf); } catch (e) {}
      continue;
    }
    if (!STATUS_NAME_RE.test(n)) continue;
    const f = path.join(STATUS_DIR, n);
    let st;
    try { st = fs.statSync(f); } catch (e) { continue; }
    if (now - st.mtimeMs > STATUS_PRUNE) { try { fs.unlinkSync(f); } catch (e) {} continue; }
    // 変わっていないファイルは読み直さない（mtime と大きさで見分ける）
    const key = st.mtimeMs + ':' + st.size;
    const old = statusCache.files.get(n);
    let rec = old && old.key === key ? old.rec : null;
    if (!rec) {
      try { rec = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { rec = null; }
    }
    if (!rec || typeof rec !== 'object') continue;
    if (typeof rec.at !== 'number') rec.at = st.mtimeMs;
    files.set(n, { key, rec });
    byName.set(n, rec);
  }
  statusCache = { at: now, byName, files };
  return statusCache;
}

// {used_percentage, resets_at(秒)} → {used, resetsAt(ISO)}（oauth の口と同じ形にそろえる）
function statusBucket(b) {
  if (!b || typeof b.used_percentage !== 'number' || !isFinite(b.used_percentage)) return null;
  const r = typeof b.resets_at === 'number' && isFinite(b.resets_at) ? new Date(b.resets_at * 1000) : null;
  return {
    used: Math.max(0, Math.min(100, Math.round(b.used_percentage))),
    resetsAt: r ? r.toISOString() : null,
  };
}

// いちばん新しい「生きている」残量。無ければ null
//
// ・**リセット時刻を過ぎた枠が1つでもある写しは、まるごと「無い」扱い**（次の段へ落とす）。
//   リセット直後に写しだけが「生きている」と、棒が空のまま理由も出ず oauth にも戻らない時間ができる
//   （新しい枠の数字は、次の返事でステータス行が走るまで写しに入らない）
// ・画面の再描画で古い rate_limits が再送されることがあるので、**同じ resets_at のあいだは
//   使用率が最大のものを採る**（使用率は枠の中で減らない）。枠が違えば resets_at が遅いほう（新しい枠）
let vibeCache = { key: '', value: null };
function liveUsage() {
  const now = Date.now();
  let at = 0;
  const pick = { session: null, week: null };
  const take = (slot, bkt, recAt) => {
    if (!bkt) return;
    const t = bkt.resetsAt ? Date.parse(bkt.resetsAt) : 0;
    const cur = pick[slot];
    if (!cur || t > cur.t || (t === cur.t && bkt.used > cur.b.used)) pick[slot] = { t, b: bkt };
    if (recAt > at) at = recAt;
  };
  for (const rec of statusRead().byName.values()) {
    const rl = rec.rate_limits;
    if (!rl || now - rec.at > STATUS_FRESH) continue;
    const session = statusBucket(rl.five_hour);
    const week = statusBucket(rl.seven_day);
    if (!session && !week) continue;
    if (usageExpired(session) || usageExpired(week)) continue;
    take('session', session, rec.at);
    take('week', week, rec.at);
  }
  if (pick.session || pick.week) {
    return { at, value: { session: pick.session && pick.session.b, week: pick.week && pick.week.b }, src: 'status' };
  }
  // 2番手：Vibe Island の写し（同じステータス行の値。中身の形は同じ）
  if (!VIBE_RL_FILE) return null;
  try {
    const st = fs.statSync(VIBE_RL_FILE);
    if (now - st.mtimeMs > STATUS_FRESH) return null;
    const key = st.mtimeMs + ':' + st.size;
    if (vibeCache.key !== key) {
      const o = JSON.parse(fs.readFileSync(VIBE_RL_FILE, 'utf8'));
      const session = statusBucket(o && o.five_hour);
      const week = statusBucket(o && o.seven_day);
      vibeCache = { key, value: (session || week) ? { session, week } : null };
    }
    const v = vibeCache.value;
    if (!v || usageExpired(v.session) || usageExpired(v.week)) return null;
    return { at: Math.floor(st.mtimeMs), value: v, src: 'vibe' };
  } catch (e) { return null; }
}

// 生きている値を覚え書きに取りこむ。oauth に戻ったときも「最後に分かった値」から出せるように。
// 覚え書きのファイルは1分に1回まで（巡回のたびに書かない）
let usageSavedAt = 0;
function usageAbsorbLive() {
  const live = liveUsage();
  if (!live) return false;
  if (live.at > usageCache.at || !usageCache.value) {
    usageCache = { at: live.at, value: live.value };
    usageSrc = live.src;
    if (Date.now() - usageSavedAt > 60 * 1000) { usageSavedAt = Date.now(); usageSave(); }
  }
  return true;
}

// 待たせない。古ければ裏で取り直しにいって、いま持っている写しを返す
// （状態の一覧が残量の取得を待って遅くなると、画面全体がもたつく）。
function usageSnapshot() {
  const now = Date.now();
  // ステータス行の写しが新しければ、それで足りる＝**oauth の口は叩かない**
  const live = usageAbsorbLive();
  if (!live && usageDue() && !usageFetching && usageMayFetch()) {
    usageStamps.push(now);
    usageFetching = fetchUsage()
      .then((v) => {
        // 取れなかったときは、前の値を出し続ける（一瞬の失敗でバーが消えないように）。
        // 12時間もったら、さすがに今の話ではないので捨てる
        if (v) { usageCache = { at: Date.now(), value: v }; usageSrc = 'oauth'; }
        else if (now - usageCache.at > USAGE_KEEP) usageCache = { at: Date.now(), value: null };
        usageSave();
      })
      .finally(() => { usageFetching = null; });
  }
  const v = usageCache.value;
  // 12時間の頭打ちは**出すときにも効かせる**。捨てる側だけに置くと、429で止められて
  // 一度も取りにいけていない間は判定そのものが走らず、何時間でも古い値が出続ける
  if (!v || now - usageCache.at > USAGE_KEEP) return null;
  const age = now - usageCache.at;
  return {
    // リセット時刻を過ぎた枠は、数字ごと落とす（残り0%と読み違えるより、無いほうがまし）
    session: usageExpired(v.session) ? null : v.session,
    week: usageExpired(v.week) ? null : v.week,
    ageMs: age,
    stale: age > USAGE_STALE,   // 画面はこれを見て棒を薄くする
    src: usageSrc,              // status（席のステータス行）／vibe／oauth
  };
}

// 「いま取り直せない」ときの理由。前の値が出ていても、止められているなら添える
// （2026-08-31：37時間バーが消えていたのに気づけなかった。黙って古いままも同じこと）。
// ステータス行の写しが生きているあいだは、oauth が止められていても困らないので言わない
function usageWaitInfo() {
  if (liveUsage()) return null;
  const retryInSec = Math.max(0, Math.round((usageRetryAt - Date.now()) / 1000));
  if (usageCache.value && !retryInSec) return null;
  return { status: usageLastStatus, retryInSec };
}

// ------------------------------------------------ 枠の記録（2026-10-22）
//
// 10分ごとに1行、~/.tsumiki-remote/usage-log.jsonl に書き足す。60日より古い行は捨てる。
// 使い道：①Pro に下げてよいかの判断（Max 5x の棒で 20% ≒ Pro の 100%）
//         ②週枠が5時間枠の何回ぶんかの換算。どちらも**数週間ぶんの実測**が要る。
// ⚠️ 記録のためだけに oauth の口は叩かない（手元の値を見るだけ）。値が15分より古いときは
//    書かない＝同じ古い数字が何行も並んで「使っていないのに一定」に見えるのを防ぐ
const USAGE_LOG = path.join(CONF_DIR, 'usage-log.jsonl');
const USAGE_LOG_EVERY = 10 * 60 * 1000;
const USAGE_LOG_KEEP = 60 * 24 * 3600 * 1000;

function usageLogPrune() {
  let text;
  try { text = fs.readFileSync(USAGE_LOG, 'utf8'); } catch (e) { return; }
  const cut = Date.now() - USAGE_LOG_KEEP;
  const lines = text.split('\n').filter(Boolean);
  const kept = lines.filter((l) => {
    try { const t = Date.parse(JSON.parse(l).t); return !isFinite(t) || t >= cut; } catch (e) { return false; }
  });
  if (kept.length === lines.length) return;
  try {
    const tmp = USAGE_LOG + '.tmp';
    fs.writeFileSync(tmp, kept.map((l) => l + '\n').join(''), { mode: 0o600 });
    fs.renameSync(tmp, USAGE_LOG);
  } catch (e) { /* 捨てられなくても書き足しは続ける */ }
}

function usageLogTick() {
  try {
    usageAbsorbLive();
    const v = usageCache.value;
    const age = Date.now() - usageCache.at;
    if (!v || age > USAGE_STALE) return;
    const b = (x) => (x && !usageExpired(x) ? x : null);
    const s = b(v.session), w = b(v.week);
    if (!s && !w) return;
    const row = {
      t: new Date().toISOString(),
      s5: s ? s.used : null, r5: s ? s.resetsAt : null,
      s7: w ? w.used : null, r7: w ? w.resetsAt : null,
      src: usageSrc, age: Math.round(age / 1000),
    };
    fs.appendFileSync(USAGE_LOG, JSON.stringify(row) + '\n', { mode: 0o600 });
  } catch (e) { /* 記録できなくても本体は動かす */ }
}
usageLogPrune();
setInterval(usageLogTick, USAGE_LOG_EVERY).unref();
setInterval(usageLogPrune, 24 * 3600 * 1000).unref();
setTimeout(usageLogTick, 60 * 1000).unref();   // 起動直後にも1行（入れ替えで10分空かないように）

// -------------------------------------------- 席ごとの文脈（2026-10-22）
//
// 会話の文脈が15万トークンを超えると1回ごとが重くなり、1時間以上あけて長い会話に戻ると
// キャッシュ（1時間でさめる）を丸ごと作り直す（30日で119回）。だから札に「文脈の大きさ」と
// 「止まって何分か」を出して、大きくて長く止まった席は新しい席で続けるのを勧める。
// 席（tmux のペイン）→ 写しのファイル名は statusline-tap.js の fileName と同じ決め方。
// 作業中が続いているのに写しが古い＝包みが外れた（設定を戻した・Claude Code の更新で変わった）。
// そのとき札の文脈は「止まった過去の値」なので、薄く出して現在値に見せない。
// 作業中になった時刻を席ごとに覚え、「作業中が1分以上続き、写しは作業中になる前より古く、10分以上前」で立てる
const CTX_OLD_MS = 10 * 60 * 1000;
const CTX_BUSY_MS = 60 * 1000;
const busySince = new Map();   // 席 → 作業中が続いている起点

function seatCtx(info, createdSec, name, status) {
  if (!info || !info.paneId) return null;
  const sock = info.socket ? path.basename(info.socket) : 'tmux';
  const safe = (x) => String(x).replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 80);
  const fname = 'pane-' + safe(sock) + '-' + safe(info.paneId.replace(/^%/, '')) + '.json';
  const rec = statusRead().byName.get(fname);
  if (!rec) return null;
  // 席より前に書かれた写しは、前の住人のもの（tmux を立て直すと %番号 が使い回される）
  if (createdSec && rec.at < createdSec * 1000 - 60 * 1000) return null;
  if (rec.tmux_socket && info.socket && rec.tmux_socket !== info.socket) return null;
  const cw = rec.context_window || {};
  const cu = cw.current_usage;
  let tok = null;
  if (cu) {
    const n = (x) => (typeof x === 'number' && isFinite(x) ? x : 0);
    tok = n(cu.input_tokens) + n(cu.cache_creation_input_tokens) + n(cu.cache_read_input_tokens);
  }
  if (!tok && typeof cw.total_input_tokens === 'number') tok = cw.total_input_tokens;
  const pc = rec.prompt_cache;
  const nowMs = Date.now();
  if (name) {
    if (status === 'busy') { if (!busySince.has(name)) busySince.set(name, nowMs); }
    else busySince.delete(name);
  }
  const since = name ? busySince.get(name) : null;
  const old = !!since && nowMs - since >= CTX_BUSY_MS && rec.at < since && nowMs - rec.at > CTX_OLD_MS;
  return {
    old,                      // 写しが古い疑い（画面は薄く出し、止まった長さは出さない）
    tok: tok || null,
    size: typeof cw.context_window_size === 'number' ? cw.context_window_size : null,
    at: rec.at,               // 最後にステータス行が走った時刻＝最後に返事が来たころ
    idleMs: Math.max(0, Date.now() - rec.at),   // 画面の時計とずれないよう、経過はこちらで出す
    cold: pc && typeof pc.expires_at === 'number' ? pc.expires_at * 1000 < Date.now() : null,
  };
}

// ------------------------------------------- Claude のログインの寿命（期限）
//
// なぜ要るか（2026-09-05 に実際に起きたこと）:
//   朝5:05 に更新用の鍵（refresh token）の期限が切れていた。手持ちの通行証
//   （access token）はまだ生きていたので、昼まで何も起きなかった。12:05 に
//   通行証が切れて更新に行き、断られ、**キーチェーンの鍵が2つとも空になった**。
//   tmux の席はどれも同じ鍵を読むので、外出中に全席が一度に「Login expired」。
//   このとき画面に出ていたのは残量バーの「?」だけで、何が起きたのか分からなかった。
//
// 期限そのものは相手方の仕様なので、こちらでは延ばせない。できるのは
// **切れる前に言うこと**と、**切れたら「ログインし直しが要る」と名指しすること**。
//
// ⚠️ ここで外に出すのは「状態」と「いつ切れるか」だけ。鍵の中身は出さない。
const AUTH_FILE = path.join(CONF_DIR, 'auth.json');
const AUTH_TTL_OK = 5 * 60 * 1000;      // 生きているときは5分おきに見れば足りる
const AUTH_TTL_BAD = 45 * 1000;         // 切れているときは短く＝ログイン直後に帯が消える

let authCache = { at: 0, value: null };   // value = { state, deadline }
let authFetching = null;
let authNotified = '';                    // 最後に iPhone へ知らせた状態

function authLoad() {
  try {
    const o = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
    if (o && typeof o.notified === 'string') authNotified = o.notified;
  } catch (e) { /* 無ければ白紙から */ }
}
function authSave() {
  try {
    const tmp = AUTH_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ notified: authNotified }), { mode: 0o600 });
    fs.renameSync(tmp, AUTH_FILE);
  } catch (e) { /* 残せなくても動きは変わらない */ }
}
authLoad();

// iPhone に一言だけ知らせる。**状態が変わったときだけ**（毎回鳴らさない）。
// 送るのは決まり文句だけで、鍵も題名も送らない（ntfy.sh は外のサーバー）。
function authNotify(state, deadline) {
  if (state === 'unknown' || state === authNotified) return;
  // ⚠️ 夜中は鳴らさない。ここでは**記録もしない**＝朝になったら、その時の状態で
  //    もう一度ここへ来る。帯（画面）のほうは時刻に関係なく、いつでも出ている。
  //    判断そのものは lib/auth.js（bin/auth_check.js で通しで試せる）
  if (AUTH.quiet()) return;
  const prev = authNotified;
  authNotified = state;
  authSave();
  // 初回の起動でいきなり「元に戻りました」とは言わない
  if (state === 'ok' && !(prev === 'expired' || prev === 'soon')) return;
  const say = AUTH.notifyText(state, deadline);
  if (!say) return;
  const when = AUTH.whenText(deadline);
  ntfySay(say, (sent) => {
    if (sent) { console.log(`auth ${state}${when ? '（' + when + '）' : ''} → iPhone に知らせた`); return; }
    // 届かなかった（Mac がオフライン等）。印を戻す＝次に期限を読んだとき、もう一度知らせる
    if (authNotified === state) { authNotified = prev; authSave(); }
  });
}
// done(true)＝ntfy が受け取った（宛先を決めていないときも、やり直しても同じなので true）
function ntfySay(say, done) {
  let topic = '';
  try { topic = fs.readFileSync(path.join(CONF_DIR, 'ntfy-topic'), 'utf8').trim(); }
  catch (e) { return done(true); }
  if (!topic) return done(true);
  // ⚠️ 日本語の見出しは curl 経由で送る（hooks/ntfy-notify.sh と同じ道）。
  //    node の fetch はヘッダに非ASCIIを載せると弾く
  execFile('/usr/bin/curl', ['-sf', '-m', '5',
    '-H', 'Title: ' + say.title, '-H', 'Tags: ' + say.tags, '-H', 'Priority: ' + say.priority,
    '-d', say.body, 'https://ntfy.sh/' + topic], { timeout: 8000 }, (e) => done(!e));
}

// 入り直した印。画面の緑の帯に使う（帯が黙って消えるだけだと、通ったのか分からない
// ＝2026-10-28 本人）。値の中ではなく別に持つ＝unknown を挟んでも消えない（反証役）。
//   by='login' … つみきリモートから入り直して、通った画面で Enter を押した
//   by='auto'  … こちらは何もしていないのに、もうすぐ／切れた → ok に戻った
// 出すのは AUTH_RENEW_SHOW のあいだだけ。時刻の比べはここ（Mac の時計）で済ませる
// ＝iPhone の時計がずれていても出たり消えたりしない
const AUTH_RENEW_SHOW = 30 * 60 * 1000;
let authRenew = { at: 0, by: '' };
let authRenewPending = false;   // Enter を押した。次に ok を読んだら 'login' の印を付ける
let authAgain = false;          // 読んでいる最中に「今すぐ読み直して」が来た

function authRead() {
  authFetching = keychainRead()
    .then((o) => {
      const v = AUTH.stateOf(o);
      const before = authCache.value && authCache.value.state;
      if (v.state === 'ok' && authRenewPending) {
        authRenew = { at: Date.now(), by: 'login' };
        authRenewPending = false;
      } else if (v.state === 'ok' && (before === 'soon' || before === 'expired')) {
        authRenew = { at: Date.now(), by: 'auto' };
      }
      authCache = { at: Date.now(), value: v };
      if (v.state !== before) console.log(`auth ${before || '—'} → ${v.state}`);
      authNotify(v.state, v.deadline);
    })
    .catch(() => {})
    .finally(() => {
      authFetching = null;
      // 読んでいる最中に頼まれた読み直しは、終わってからもう1回（取りこぼさない）
      if (authAgain) { authAgain = false; authRead(); }
    });
}

// 期限を今すぐ読み直す（通った画面で Enter を押した直後）
function authRefreshNow() {
  if (authFetching) { authAgain = true; return; }
  authRead();
}

// 待たせない。古ければ裏で読み直して、いま持っている写しを返す（残量と同じ作り）
function authSnapshot() {
  const now = Date.now();
  const ttl = (authCache.value && authCache.value.state === 'ok') ? AUTH_TTL_OK : AUTH_TTL_BAD;
  if (!authFetching && now - authCache.at > ttl) authRead();
  const v = authCache.value;
  if (v && v.state === 'ok' && authRenew.at && now - authRenew.at < AUTH_RENEW_SHOW) {
    return Object.assign({}, v, { renewedAt: authRenew.at, renewedBy: authRenew.by });
  }
  return v;
}

// ⚠️ **画面が開いていなくても見張る。** /api/state からしか呼ばないと、iPhone で
// アプリを開いているあいだしか気づけない＝出先で知らせが届かない（それではこの
// 仕組みの意味が無い。今回いちばん困ったのが「離れているあいだに切れた」だった）。
// 1分ごとに様子を見て、実際にキーチェーンを読むのは上の TTL のぶんだけ
// ＝生きていれば5分に1回、切れていれば45秒に1回。
setInterval(authSnapshot, 60 * 1000);
authSnapshot();   // 起動した直後にも1回（再起動をまたいで黙り込まないように）

// ------------------------------------------- 席を使わずにログインし直す
//
// 公式の `claude auth login` を裏で1本だけ動かす（lib/relogin.js）。席の画面は読まない。
const RELOGIN = require('./lib/relogin');
// 毎回探す＝入れ方が変わって置き場が動いても追いつく。無ければ ''
function claudeBin() {
  return ['/opt/homebrew/bin/claude', path.join(os.homedir(), '.local/bin/claude'), '/usr/local/bin/claude']
    .find((f) => fs.existsSync(f)) || '';
}
let reloginFrom = 0;   // コードを送る前の期限
const relogin = RELOGIN.createRelogin({
  bin: () => claudeBin() || 'claude', cwd: os.homedir(), log: (s) => console.log(s),
  // 鍵が新しくなった＝期限が、送る前より先へ延びている
  async saved() {
    const v = AUTH.stateOf(await keychainRead());
    return v.state === 'ok' && v.deadline > Math.max(reloginFrom, Date.now()) + 60 * 1000;
  },
  onDone() { authRenewPending = true; authRefreshNow(); },
});
process.on('exit', () => relogin.cancel());

// Claude Code が新しくなったら、この道がまだ通るかを先に確かめる（本番は月に1回しか来ない＝
// 壊れていても当日まで気づけない）。隔離した空の置き場でURLを出させ、架空のコードを1回送って
// 「断られて次のURLが出る」まで見る＝本物の鍵には触れない。
// ・2回続けてだめ（10分あき）なら知らせる＝更新の途中や一瞬の不調では鳴らさない
// ・知らせが実際に届いてから印を書く。夜中は鳴らさず朝もう一度
// ・だめだった版は、サーバーが起き直すたびに見直す（こちらを直したら印が「よし」に戻る）
const PROBE_FILE = path.join(CONF_DIR, 'relogin-probe.json');
const PROBE_CODE = 'probe' + 'x'.repeat(30) + '#' + 'x'.repeat(30);
let probing = false, probeBad = 0, probeSeen = '';
function reloginProbe() {
  if (probing || process.env.TSUMIKI_USAGE_OFF) return;
  const bin = claudeBin();
  let stamp = 'なし';
  try { const real = fs.realpathSync(bin); stamp = real + ':' + fs.statSync(real).mtimeMs; } catch (e) { /* 無い */ }
  let rec = {};
  try { rec = JSON.parse(fs.readFileSync(PROBE_FILE, 'utf8')) || {}; } catch (e) { /* 初めて */ }
  if (rec.stamp === stamp && (rec.ok || probeSeen === stamp)) return;
  probing = true;
  const save = (ok) => {
    probeSeen = stamp;
    try { fs.writeFileSync(PROBE_FILE, JSON.stringify({ stamp, ok, at: Date.now() }), { mode: 0o600 }); } catch (e) { /* 次も見るだけ */ }
  };
  const end = (ok) => {
    console.log('relogin 点検 ' + (ok ? 'よし' : 'だめ'));
    if (ok) { probeBad = 0; save(true); probing = false; return; }
    if (rec.stamp === stamp) { save(false); probing = false; return; }   // この版はもう知らせてある
    if (++probeBad < 2 || AUTH.quiet()) { probing = false; return; }
    ntfySay({ title: 'ログインの準備を直してください', tags: 'wrench', priority: 'high',
      body: 'Claude Code の更新で「ログインし直す」が動かなくなりました。Claude に「ログインを直して」と送ってください' },
    (sent) => { if (sent) { save(false); probeBad = 0; } probing = false; });
  };
  if (!bin) return end(false);
  let dir;
  try { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relogin-')); } catch (e) { probing = false; return; }
  const t = RELOGIN.createRelogin({ bin, cwd: dir, env: { CLAUDE_CONFIG_DIR: dir } });
  t.start();
  let first = 0;
  const tick = setInterval(() => {
    const v = t.view();
    if (v.state === 'url' && !first) { first = v.id; t.submit(PROBE_CODE); return; }
    const ok = v.state === 'url' && v.id !== first;
    if (!ok && v.state !== 'error') return;   // どの段にも時間切れがあるので、必ずどちらかで終わる
    clearInterval(tick);
    t.cancel();
    setTimeout(() => { fs.rm(dir, { recursive: true, force: true }, () => {}); end(ok); }, 1000);
  }, 300);
}
setInterval(reloginProbe, 10 * 60 * 1000).unref();
setTimeout(reloginProbe, 5000).unref();

// ---------------------------------------------------------- MacBook の電池
//
// 出先から見ているとき、いちばん困るのは Mac の電池が切れること。切れた瞬間に
// 全部のセッションが消えて、こちらからは何が起きたのかも分からなくなる。
//
// pmset は速い（10ms 前後）が、スマホは1.5秒ごとに聞きに来る。そのたびに
// プロセスを起こしていたら、残量を見るために電池を削ることになる。30秒ためる。
const BATT_TTL = 30 * 1000;
let battCache = { at: 0, value: null };
let battFetching = null;

// 例) -InternalBattery-0 (id=...)  64%; discharging; 3:21 remaining present: true
// 電池のない Mac（mini 等）はこの行が出ない → null＝スマホ側は何も出さない。
// 残り時間は「(no estimate)」になることがあるので、無くても諦めない
function parseBatt(out) {
  const m = /(\d+)%;\s*([A-Za-z ]+);/.exec(out);
  if (!m) return null;
  const state = m[2].trim().toLowerCase();
  const t = /(\d+):(\d+)\s+remaining/.exec(out);
  const min = t ? Number(t[1]) * 60 + Number(t[2]) : 0;
  return {
    pct: Math.max(0, Math.min(100, Number(m[1]))),
    ac: /'AC Power'/.test(out),
    charging: state === 'charging' || state === 'finishing charge',
    // 0:00 は「計算中」か「満充電」。時間として見せると嘘になる
    remainMin: min > 0 ? min : null,
  };
}

function batterySnapshot() {
  if (Date.now() - battCache.at > BATT_TTL && !battFetching) {
    battFetching = new Promise((resolve) => {
      execFile('/usr/bin/pmset', ['-g', 'batt'], { timeout: 4000 }, (err, stdout) => {
        // 取れなければ黙って消す。電池表示が出ないだけで他は普通に動く
        battCache = { at: Date.now(), value: err ? null : parseBatt(stdout || '') };
        resolve();
      });
    }).finally(() => { battFetching = null; });
  }
  return battCache.value;
}

// ---------------------------------------------------------------- tmux

const NAME_RE = /^[A-Za-z0-9_.-]{1,32}$/;

// 複数行の指示を貼り付けるときに使う、名前つきの控え置き場。
// 送信ごとに別の名前にする（固定名だと、load と paste の間の await に別の送信が
// 割り込んで、指示が別の席に入った＝60回中60回食い違い）
let pasteSeq = 0;
const nextPasteBuf = () => `tsumiki-remote-${process.pid}-${++pasteSeq}`;

// 1行の本文を tmux の引数として渡すときの下ごしらえ（2026-09-02）。
//
// tmux は argv を「コマンドの並び」として読み直すので、本文をそのまま最後の引数に
// 置くと2つ壊れる。どちらも実測で確認した（tmux 3.7b・display-message -p で検証）。
//
//   ① 末尾のセミコロンをコマンドの区切りとして剥がす。
//      `color: red;` → 届くのは `color: red`。本文が `;` 1文字だけなら引数ごと消えて
//      Enter しか飛ばない。**いままで100%欠けていた。**
//      man tmux:「trailing semicolons ... should be escaped twice」のとおり、
//      末尾だけ `\;` にすると `;` として届く（`abc;`→`abc\;`→`abc;`）。
//      すでに `\;` で終わっている本文も、同じ足し方で `abc\\;`→`abc\;` と正しく届く。
//   ② 先頭が `-` の本文を旗（オプション）と読む。「-y をつけて」は
//      `unknown flag -y` で 500 になり、送信そのものが失敗していた。
//      こちらは引数の終わり印 `--` を `-l` の直後に置いて塞ぐ（呼び出し側）。
//
// 途中のセミコロン（`color: red;x`）は無傷なので触らない。
// 複数行は load-buffer（標準入力）経由なので、どちらも元から影響しない。
function sendKeysArg(text) {
  return text.endsWith(';') ? text.slice(0, -1) + '\\;' : text;
}

// 送れる本文の上限。以前は readBody の既定 64KB のままで、日本語なら約21,800字で
// 黙って切れていた（プレビューの「本文をぜんぶコピー」で制作物HTMLを貼ると普通に超える）。
// 上限そのものは残す（際限なく受けると tmux に丸ごと流し込むことになる）が、
// 現実の貼り付けでは当たらない大きさにする。当たったときは 413 と日本語の理由が返る。
const SEND_LIMIT = 8 * 1024 * 1024;

// tmux の引数として1回に渡せる本文の実測上限（tmux 3.7b・2026-09-02）。
// 16,000B は通り、16,400B から `command too long` で 500 になる。
// これを超える1行は load-buffer（標準入力）へ回す。半分にして余裕を取っている。
const SEND_ARGV_MAX = 8 * 1024;

// LaunchAgent から起動すると LANG が空になり、tmux が UTF-8 モードにならない。
// そのままだと日本語の指示を送ったときに1バイトずつ化ける。-u と合わせて明示する。
const TMUX_ENV = Object.assign({}, process.env, {
  LANG: process.env.LANG || 'ja_JP.UTF-8',
  LC_CTYPE: process.env.LC_CTYPE || 'ja_JP.UTF-8',
});

function tmux(args, { timeout = 5000 } = {}) {
  return new Promise((resolve) => {
    execFile(TMUX, ['-u'].concat(args), { timeout, env: TMUX_ENV, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ ok: !err, out: stdout || '', err: (stderr || '') + (err ? String(err.message) : '') });
    });
  });
}

// 本文を標準入力から渡す版（load-buffer 用）。指示の本文を引数に混ぜると、
// 長文で「引数が長すぎる」に当たるうえ、記号の扱いも面倒になる
function tmuxStdin(args, input) {
  return new Promise((resolve) => {
    const cp = execFile(TMUX, ['-u'].concat(args), { timeout: 5000, env: TMUX_ENV },
      (err, stdout, stderr) => {
        resolve({ ok: !err, out: stdout || '', err: (stderr || '') + (err ? String(err.message) : '') });
      });
    cp.stdin.on('error', () => {});   // 先に閉じられても落とさない
    cp.stdin.end(input);
  });
}

// ------------------------------------------------------- 端末の寸法（幅と高さ）
//
// tmux は誰も繋いでいないと 80x24 で作られる（default-size）。Claude Code は
// 「80桁ある前提」で枠を描くので、スマホ（実測 約47〜55桁）では必ず折り返し、
// 罫線が散らばって読めなくなる（2026-08-13）。
// なので「スマホに入る桁数」を画面側で測って送ってもらい、その幅に合わせる。
// 高さは画面に合わせない。Claude Code は端末が短いと自分で中身を畳んで
// 「✂ 7 lines hidden」にしてしまう＝スマホにそもそも届かなくなるため、
// 畳まれない程度に高く固定する。
const ROWS = 45;
// 全画面の描き方（2026-10-03）。Claude Code を CLAUDE_CODE_NO_FLICKER=1 で起動すると、tmux の
// 履歴に流さず窓の中に会話を自分で描く。幅を変えると**会話全体**を新しい幅で描き直す
// （今の描き方は見えている45行だけ。上へ流れた分は書かれたときの幅で固まり、iPhone で書かれた
// 部分が iPad でも51桁のまま残った）。窓の高さを400行にして、画面側が読む量（lines=400）と揃える。
// このアプリから作る Claude の席だけに使う。印（FULL_OPT）の付いた席だけを400行にする。
// ⚠️ 今の描き方の席を400行にしてはいけない。中身が窓に収まった瞬間に会話を最初から描き直し、
//    同じ会話が2本並ぶ（反証役が実測）。だから起動に失敗して黙って今の描き方に戻った席・
//    Claude を終えた席（裏画面でなくなる）は、印を外して45行に戻す（→ seatRows）
// 止めるときは LaunchAgent に TSUMIKI_FULLSCREEN=0（今ある席はそのまま）
const FULLSCREEN = process.env.TSUMIKI_FULLSCREEN !== '0';
const FULL_OPT = '@tsumiki_full';
const ROWS_FULL = 400;
const FULL_ENV = 'CLAUDE_CODE_NO_FLICKER=1 ';
const COLS_MIN = 40;
const COLS_MAX = 240;   // 広い PC の画面（index.html の measureCols と同じ上限。2026-12-23 に160から）
const COLS_DEFAULT = 60;

function clampCols(v) {
  const n = Math.round(Number(v));
  if (!isFinite(n)) return null;
  return Math.max(COLS_MIN, Math.min(COLS_MAX, n));
}

// いま何桁にしてあるか。毎回 tmux を叩くと2秒おきの取得のたびに resize が走るので、
// 変わったときだけ動かす（同じ幅で resize しても実害はないが、無駄に SIGWINCH が飛ぶ）
const sized = new Map();

// いつリサイズしたか。judge() が「折り返しが変わっただけの画面」を
// 「動いた」と数えないために要る（→ RESIZE_GRACE_MS のところに理由）
const resizedAt = new Map();

// いま何桁で開いているかを tmux に聞く。取れなければ 0
async function windowWidth(name) {
  const r = await tmux(['display-message', '-p', '-t', '=' + name + ':', '#{window_width}']);
  const n = parseInt((r.out || '').trim(), 10);
  return Number.isFinite(n) ? n : 0;
}

// その席の高さ。全画面の印があれば400行、無ければ45行。
// 全画面の Claude は端末の裏画面（alternate screen）で動く＝`#{alternate_on}` が1。
// 印があるのに裏画面でない＝起動に失敗して黙って今の描き方に戻った・Claude を /exit してシェルに戻った。
// そのまま400行だと、そこで今の描き方の Claude（claude --resume など）を動かしたとき会話が2本並ぶので、
// 印を外して45行に戻す。
// ⚠️ 履歴の行数（history_size）では見分けられない。400行の窓は埋まるまで履歴に流さないので、
//    戻っても出力が400行を超えるまで0のまま（反証役が実測）。
// ⚠️ 作った直後は Claude が立ち上がるまで裏画面ではない。席を作ってから FULL_GRACE_S は見ない
const FULL_GRACE_S = 40;
async function seatRows(name) {
  const r = await tmux(['display-message', '-p', '-t', '=' + name + ':',
    `#{${FULL_OPT}}|#{alternate_on}|#{session_created}|#{window_height}`]);
  if (!r.ok) return { rows: ROWS, height: 0 };
  const [full, alt, created, h] = r.out.trim().split('|');
  const height = Number(h) || 0;
  if (full !== '1') return { rows: ROWS, height };
  if (alt === '1' || Date.now() / 1000 - Number(created) < FULL_GRACE_S) return { rows: ROWS_FULL, height };
  await tmux(['set-option', '-u', '-t', '=' + name + ':', FULL_OPT]);
  console.log(`full ${name} 裏画面でなくなった（今の描き方に戻った・Claude を終えた）ので45行に戻す`);
  return { rows: ROWS, height };
}

// 高さを合わせる（幅はそのまま）。全画面の席の400行と、そこから外れた席の45行戻し。
// ⚠️ 今の描き方の席は、高さだけでは動かさない（Mac のターミナルで繋いだ高さを、幅が同じなのに
//    取り上げない＝前からの動きのまま。幅を変えるときの resizeWindow でだけ45行に戻る）
async function fitHeight(name, rowsInfo, wasFull) {
  const { rows, height } = rowsInfo;
  if (!height || height === rows) return;
  if (rows !== ROWS_FULL && !wasFull) return;
  await tmux(['resize-window', '-t', '=' + name + ':', '-y', String(rows)]);
  await tmux(['set-window-option', '-t', '=' + name + ':', 'window-size', 'latest']);
  resizedAt.set(name, Date.now());
  forgetScreen(name);
}

// 画面を見ているあいだ、ときどき全画面の席の高さを確かめる（幅が変わらないと resizeWindow が
// 走らないため）。Mac のターミナルで繋いで高さが縮んだあとも、ここで400行に戻る。席ごとに10秒に1回
const fullCheckedAt = new Map();
async function checkFull(name) {
  const now = Date.now();
  if (now - (fullCheckedAt.get(name) || 0) < 10000) return;
  fullCheckedAt.set(name, now);
  const r = await tmux(['display-message', '-p', '-t', '=' + name + ':', `#{${FULL_OPT}}`]);
  const wasFull = r.ok && r.out.trim() === '1';
  if (!wasFull) return;
  await fitHeight(name, await seatRows(name), true);
}

async function resizeWindow(name, cols) {
  if (!NAME_RE.test(name)) return;
  const want = clampCols(cols);
  if (!want) return;
  // ⚠️ 覚えている値（sized）だけで「もう合っている」と判断しない。resize のあと
  // window-size latest に戻しているので、MacBook のターミナルから繋ぐなど、
  // 別のクライアントが来ると幅はそちらに合わせて変わってしまう。そのとき
  // 覚えている値のせいで直しにいかず、スマホでは崩れたまま残っていた
  // （2026-09-01 点検で判明）。実際の幅を見て決める
  if (await windowWidth(name) === want) { sized.set(name, want); return checkFull(name); }
  sized.set(name, want);
  const { rows } = await seatRows(name);
  await tmux(['resize-window', '-t', '=' + name + ':', '-x', String(want), '-y', String(rows)]);
  // resize-window はその窓を window-size manual に切り替える。そのままだと
  // MacBook のターミナルから繋いだときも 60桁のままになってしまうので、
  // 「最後に繋いだ相手に合わせる」既定に戻す（いまの寸法はそのまま残る）
  await tmux(['set-window-option', '-t', '=' + name + ':', 'window-size', 'latest']);
  resizedAt.set(name, Date.now());   // 折り返しが直るまでの猶予は、ここから数える
  forgetScreen(name);                // 幅が変われば画面も変わる＝撮り置きは捨てる
}

// 絵文字の幅を Claude Code の数え方にそろえる（2026-10-10）。
// ⚠️ tmux 3.7b は、肌の色（🏻〜🏿）を前の絵文字と1つにまとめる相手の一覧が古く、🤲🏻 ✌🏻 🫶🏻 など
//    64個を「絵文字2マス＋肌の色2マス＝4マス」と数える（👍🏻 は2マス）。Claude Code は2マスと数えるので、
//    全画面の描き方（NO_FLICKER）では書き足すたびに位置が2マスずつずれ、行の端ではみ出して
//    下の罫線が消える・止まったスピナーや古い ❯ 行が残る＝入力欄を見失って送れなくなる（work7 の実物。
//    51桁の席で 🤲🏻 入りの返事を出させて再現・絵文字なしでは崩れない）。
//    肌の色を0マスにすると、まとめられた／まとめられないの両方で2マスになる（表の罫線の位置で全行一致を実測）。
// ⚠️ 単体の ☝ ⛹ ✌ ✍ 🏋 🏌 🕴 🕵 🖐（異体字セレクタ️なし）は tmux 2マス・Claude 1マスでまだずれる。
//    これを1マスに直すと ✌🏻 が1マスになって逆にずれる（実測）ので直さない。iPhone のキーボードは ✌️ と️付きで入れる
//    （と思われる・未確認）ので、ずれるのは主に Claude が裸のまま書いたとき。送る文に️を足す案は、`!grep ✌` などの意味を変えるのでやめた（反証役）
// ⚠️ 正本は ~/.tmux.conf（どの道で tmux が起きても効く）。ここは、何も入っていないときだけの入れ直し
const EMOJI_WIDTHS = 'U+1F3FB=0,U+1F3FC=0,U+1F3FD=0,U+1F3FE=0,U+1F3FF=0';
// ⚠️ すでに何か入っていれば触らない。-a なしで入れると配列ごと置き換わり、~/.tmux.conf に足した分を消す（反証役が実測）
async function fixEmojiWidths() {
  const cur = await tmux(['show-options', '-s', 'codepoint-widths']);
  if (cur.ok && /codepoint-widths\[\d+\]/.test(cur.out)) return;
  const r = await tmux(['set-option', '-s', 'codepoint-widths', EMOJI_WIDTHS]);
  if (!r.ok && !/no server running|error connecting/i.test(r.err || '')) console.log('codepoint-widths を入れられない: ' + (r.err || '').slice(0, 120));
}

// 描き崩れた画面を描き直させる（2026-10-10）。
// ⚠️ tmux と Claude Code で文字の幅の数え方が食い違うと（→ EMOJI_WIDTHS）、全画面の描き方では
//    下の罫線が消えて古い ❯ 行や止まった「…ing」が残ったままになる（work7 の実物：CPU 0.2%＝止まっているのに
//    スピナーが残り、入力欄の下の罫線が無かった）。そのまま nobox で止めると、何度送っても送れない。
//    幅を1桁ずらして戻すと SIGWINCH で全体を描き直すので、ずれた跡は消える（work7 で実測）。
// ⚠️ ずれる字がまだ画面に見えていて、その行が端まで届くときは、描き直してもまた崩れる（試験の席で実測）＝万能ではない
async function redrawSeat(name) {
  if (!NAME_RE.test(name)) return;
  const w = await windowWidth(name);
  if (!w) return;
  const { rows } = await seatRows(name);
  resizedAt.set(name, Date.now());   // 1回目から「折り返しが変わっただけ」と数えさせる（反証役）
  await tmux(['resize-window', '-t', '=' + name + ':', '-x', String(w + 1), '-y', String(rows)]);
  await new Promise((r) => setTimeout(r, 300));
  await tmux(['resize-window', '-t', '=' + name + ':', '-x', String(w), '-y', String(rows)]);
  await tmux(['set-window-option', '-t', '=' + name + ':', 'window-size', 'latest']);
  resizedAt.set(name, Date.now());
  forgetScreen(name);
  await new Promise((r) => setTimeout(r, 900));
}

// tmux は書式出力中のタブを "_" に潰すので、区切りには使えない
const SEP = '|::|';

// 「本当に0件」と「tmux が答えなかった」は区別する。混ぜると、一時的な失敗を
// 「セッションが1つも無い」と誤読して、間違った案内や判定をしてしまう。
const NO_SERVER_RE = /no server running|error connecting to|no such file or directory/i;

// 「どのモデルで始めたか」の覚え場所。tmux のセッションに付ける自前の印
// （@ で始まる名前はユーザー用の置き場として tmux が用意している）。
// 席と一緒に消えるので後始末が要らず、サーバーを入れ替えても残る。
// ⚠️ 覚えているのは「始めたときに選んだもの」だけ。あとから中で /model を
//    打って変えた場合は追いかけられない（外から見る手がかりが無い）。
const MODEL_OPT = '@tsumiki_model';

// 手で付けた名前（つみきリモートの「名前を変える」）。同じく席そのものに書く。
// ⚠️ tmux の席の名前（work1 等）とは別物。あちらは全部の口で席を指す合鍵なので、
//    日本語も空白も入れられない。ここは**見せるためだけ**の名札にする。
// Claude Code が書き続ける自動の題名（pane_title）は消さずに残す。名札がある席は
// 名札を出し、自動題名は席のメニューの中に置く（「いま何をしているか」を捨てない）。
const TITLE_OPT = '@tsumiki_title';
const LABEL_MAX = 40;

// 中断（hold）の札の置き場。**席そのもの**に書く（上の2つと同じ棚）。
// 2026-09-05 まではサーバーのメモリ（pausedSeat）だけに持っていた。それでも
// 「縁が青いか」を変えるだけなら痛くなかったが、この日から札は
// **「まとめて終わらせるで残す」という意味**を持った。メモリだけだと
// サーバーを入れ替えた瞬間に札が全部降りて、守られていたはずの席が
// 消せる側に戻る（しかも画面上は何も起きていないように見える）。
// 席と一緒に生き死にする場所へ移して、入れ替えでも残るようにする。
const HOLD_OPT = '@tsumiki_hold';

// 保護の札（2026-10-12）。「まとめて終わらせる」で**消さない**ための印。
// 中断（hold）と分けた理由＝hold は「止めて置いてある・あとで続きを頼む」の意味で、
// あとで本人が続きの指示を書く。ただ残しておきたいだけの席にそれを付けると、
// 縁が青く光り続けて「あとで戻る席」が見分けられなくなる。
// 保護は**残すことだけ**を意味する。縁の色も状態も変えず、札に鍵の絵が付くだけ。
// 置き場は上と同じ席そのもの＝サーバーを入れ替えても残り、席と一緒に消える。
// ⚠️ 1件ずつの「終了」は止めない（画面側で確認を1枚はさむだけ）。自分で狙って
//    押したものまで断ると、保護を外す→終わらせる、の2手が毎回要る
const KEEP_OPT = '@tsumiki_keep';

// 名札に使ってよい形にそろえる。ここを通さないと2つ壊れる：
//  ・改行や制御文字が入ると tmux の1行1席の出力がずれる
//  ・区切りの SEP がそのまま入ると、下の split で列がずれて別の席に見える
function cleanLabel(v) {
  return String(v == null ? '' : v)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .split(SEP).join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, LABEL_MAX);
}

// ------------------------------------------------ 席ごとの短いメモ
//
// 会話の途中で出てくる短い言葉（あとで見る番号・言い直したい一言）を、画面を離れずに
// 書き留めておく場所。**tmux には何も送らない**＝Claude はこのメモを読まない
// （⏸ 始まりのメモは hold で席が bin/memo.js から書くもの。unhold では送らない。2026-11-30）
// （つみきリモートの中だけで見えればよい、という決め。2026-09-12）。
// 端末の localStorage ではなく Mac 側に置く理由：iPhone で書いたものを Mac の
// ブラウザでもそのまま見たい／Safari のデータを消しても消えないようにしたい。
// ⚠️ 中身はログに出さない。人が自由に打つ場所＝お客様の名前が入りうる
//    （/api/send・/api/rename と同じ扱い）。
const MEMO_FILE = path.join(CONF_DIR, 'memos.json');
const MEMO_MAX = 200;    // 1件の長さ（字）。送り先バーの1行に収まる範囲で足りる
const MEMO_KEEP = 100;   // 残す席の数。畳んだ席のぶんが永久に積もらないための蓋
let memos = {};          // { 席の名前: { text, at } }

// メモに使ってよい形にそろえる。改行は潰す（1行の欄なので、入れても見えない）
function cleanMemo(v) {
  return String(v == null ? '' : v)
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MEMO_MAX);
}

function memoLoad() {
  try {
    const o = JSON.parse(fs.readFileSync(MEMO_FILE, 'utf8'));
    if (!o || typeof o !== 'object') return;
    for (const k of Object.keys(o)) {
      const t = cleanMemo(o[k] && o[k].text);
      if (t) memos[k] = { text: t, at: Number(o[k].at) || 0, born: Number(o[k].born) || 0,
                          closed: !!(o[k] && o[k].closed) };
    }
  } catch (e) { /* 無ければ無いでよい（初回・壊れていたときは白紙から） */ }
}

function memoSave() {
  // 新しい順に MEMO_KEEP 件だけ残す。席を畳んでもメモは消しに行かない
  // （畳んだあとで「何を書いたか」を見たいことがある）ので、ここで頭を押さえる
  const old = Object.keys(memos).sort((a, b) => (memos[b].at || 0) - (memos[a].at || 0)).slice(MEMO_KEEP);
  for (const n of old) delete memos[n];
  try {
    const tmp = MEMO_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(memos), { mode: 0o600 });
    fs.renameSync(tmp, MEMO_FILE);   // 書きかけを読ませない
  } catch (e) { /* 残せなかった回は諦める（画面側が次の巡回でもう一度送ってくる） */ }
}
// そのメモが「いま座っている席のもの」か。
// ⚠️ 席の名前（work1〜9）は使い回される。席を畳んでもメモは消さない決めなので、
//    名前だけで配ると **新しく作った席に前の住人のメモが出る**（2026-09-16 実証）。
//    メモには書いた席の誕生時刻（born）を控えてあるので、違えば別の席＝出さない。
//    born の無い古いメモは「書いた時刻が席の誕生より後か」で見る（席より前に
//    書けたメモは無い＝前のものなら前の住人のもの）。
//    created が 0＝誕生時刻が読めなかった周は、これまでどおり出す。
//    打った字がひとりでに消えるほうが、事故として重い。
// 席が畳まれた／同じ名前で作り直されたら、その名前のメモに「別の席になった」印を
// 付ける。⚠️ 席の誕生時刻は**秒どまり**なので、消してすぐ作り直すと born が一致して
// しまう（2026-09-16 実測：1秒以内に作り直したら前のメモが出た）。時刻に頼らない
// 最後の関門がこれ。文字はファイルに残し、画面に出さないだけ
function memoClose(name) {
  const m = memos[name];
  if (!m || m.closed) return;
  m.closed = true;
  memoSave();
}

// 席が生まれた時刻（UNIX秒）を席そのものに聞く。無い席・読めない席は 0。
// 巡回の写し（lastSeat）に無いときだけ使う保険
async function seatBorn(name) {
  if (!NAME_RE.test(name)) return 0;
  const r = await tmux(['display-message', '-p', '-t', '=' + name + ':', '#{session_created}']);
  return r.ok ? Number(String(r.out).trim()) || 0 : 0;
}

function memoOf(name, created) {
  const m = memos[name];
  if (!m || m.closed) return null;
  if (!created) return m.text;
  if (m.born) return m.born === created ? m.text : null;
  return m.at >= created * 1000 ? m.text : null;
}

memoLoad();

// 札の並び＝**作った時刻の新しい順**（左が新しい・右が古い）。2026-09-16
// tmux の list-sessions は**名前順**で返す。名前は空いている番号を使い回す
// （work2 を畳んだあとに作ると、また work2）ので、名前順のままだと新しい席が
// 古い席のあいだに割り込む。同じ秒に作った席は番号の大きいほうを新しいとみなす
function newestFirst(list) {
  const num = (s) => Number(String(s.name).replace(/^\D+/, '')) || 0;
  return list.slice().sort((a, b) => (b.created || 0) - (a.created || 0) || num(b) - num(a));
}

async function listSessions() {
  // 名札は**いちばん最後**に置く。中身は人が打つ自由な字なので、万一 SEP が
  // 混じっても、後ろを全部つなぎ直せば前の列（名前・モデル）は無事でいられる
  // （列を足すときは名札の前に入れて、下の slice の数を1つ増やす）
  const r = await tmux(['list-sessions', '-F',
    `#{session_name}${SEP}#{window_name}${SEP}#{session_activity}${SEP}#{${MODEL_OPT}}${SEP}#{${HOLD_OPT}}${SEP}#{session_created}${SEP}#{${KEEP_OPT}}${SEP}#{${TITLE_OPT}}`]);
  if (!r.ok) return { ok: NO_SERVER_RE.test(r.err), sessions: [] };
  const sessions = r.out
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const cols = line.split(SEP);
      const [name, window, activity, model, hold, created, keep] = cols;
      return { name, window, activity: Number(activity) || 0, model: (model || '').trim(),
               hold: String(hold || '').trim() === '1',
               // 席が生まれた時刻（UNIX秒）。同じ名前で作り直した席を「別の席」と
               // 見分ける印。メモの持ち越しを止めるのに使う（→ memoOf）
               created: Number(created) || 0,
               keep: String(keep || '').trim() === '1',
               label: cleanLabel(cols.slice(7).join(SEP)) };
    });
  // 席に書いてあるほうが正本。メモリの札はその写しなので、一覧を取るたびに
  // 合わせ直す＝サーバーを入れ替えた直後の1回目で、札がひとりでに戻ってくる
  for (const s of sessions) {
    if (s.hold) pausedSeat.add(s.name); else pausedSeat.delete(s.name);
  }
  return { ok: true, sessions: newestFirst(sessions) };
}

// そのセッションについて「何が動いているか」「題名」「どこ」を1回で取る。
// ここが見えないと「AIに話しかけたつもりがシェルに打っていた」が起きる。
async function paneInfo(name) {
  const empty = { cmd: '', title: '', cwd: '', paneId: '', socket: '' };
  if (!NAME_RE.test(name)) return empty;
  // ペインの番号（%12）と tmux のソケットは、ステータス行の写しと席を結ぶのに使う（→ seatCtx）。
  // 題名（pane_title）は自由な字なので**いちばん最後**に置く（SEP が混じっても前の列は無事）
  const r = await tmux(['display-message', '-p', '-t', '=' + name + ':',
    `#{pane_current_command}${SEP}#{pane_current_path}${SEP}#{pane_id}${SEP}#{socket_path}${SEP}#{pane_title}`]);
  if (!r.ok) return empty;
  const cols = r.out.replace(/\n+$/, '').split(SEP);
  const [cmd, cwd, paneId, socket] = cols;
  return { cmd: (cmd || '').trim(), title: cols.slice(4).join(SEP).trim(), cwd: (cwd || '').trim(),
           paneId: (paneId || '').trim(), socket: (socket || '').trim() };
}

// 一覧に出す題名。work1 のような機械の名前ではどれがどれか分からないので、
// Claude Code がターミナルの題名に書いている「いま何をしているか」を使う
//   例: ⠐ つみきリモートの閉じるボタン機能を修正
// 何も書かれていなければ（素のシェル等）ホスト名やパスが入っているだけなので、
// それらは題名とみなさずフォルダ名に落とし、最後はセッション名に戻す。
const MACHINE = os.hostname();
const SPINNER_RE = /^[⠀-⣿✻✽✶✳✢◐◑◒◓*·•\s]+/; // 先頭の点字スピナー等（◐◑◒◓＝回る半円）

function titleOf(info, name) {
  let t = String(info.title || '').replace(SPINNER_RE, '').trim();
  if (t === MACHINE || t === MACHINE.replace(/\.local$/, '') || /^\S+@\S+$/.test(t)) t = '';
  if (/^[~/]/.test(t)) t = path.basename(t);
  if (t === '~' || t === '/' || t === '.') t = '';
  if (!t && info.cwd) t = path.basename(info.cwd);
  return (t || name).slice(0, 60);
}

function kindOf(cmd) {
  if (/^claude/i.test(cmd)) return 'claude';
  if (/^(codex|gemini|aider)/i.test(cmd)) return 'agent';
  if (/^(zsh|bash|sh|fish)$/i.test(cmd)) return 'shell';
  return 'other';
}

// いま見えている画面だけ（状態判定はこちらを使う。履歴を混ぜると
// 一度出た「Do you want…」がいつまでも残って返答待ちに見えてしまう）
// 空行の長い並びは1行に詰める（2026-10-03）。全画面の描き方（CLAUDE_CODE_NO_FLICKER）では
// 窓の高さいっぱいに描くので、会話が短いうちは本文と入力欄のあいだに数百行の空行が入る。
// そのままだと「下から16行」に質問が入らず、番号で聞いているのに待機に見えた（試験の席で実測）
function squeezeBlank(text) {
  return text.replace(/\n(?:[ \t]*\n){3,}/g, '\n\n');
}

async function captureScreen(name) {
  if (!NAME_RE.test(name)) return null;
  const r = await tmux(['capture-pane', '-p', '-t', '=' + name + ':']);
  return r.ok ? squeezeBlank(r.out.replace(/\s+$/, '')) : null;
}

// 履歴込み（画面表示はこちら）
// 同じ1周期のあいだ、同じ席の画面は1回だけ撮る（2026-09-02）。
//
// 画面側は1.5秒ごとに /api/state と /api/pane を投げる。いま見ている席は
// **両方から** capture-pane されていて、1周期に2本ムダに起動していた（実測 1本 3.5ms）。
// しかも2本は撮った時刻が違うので、judge() が同じ周期で違う画面を2回見ることになり、
// 一覧の札と作業画面の状態が食い違う原因にもなっていた。
//
// ・撮っている最中に同じ席を頼まれたら、その結果を待ち合わせる（＝完全に同じ中身）
// ・撮り終えた直後（SCREEN_TTL）も同じ結果を配る。並列に投げても取りこぼさないため
// ⚠️ まとめて片付ける /api/killmany では**使わない**。あれは消す直前に本当に
//    いまの画面を見て「作業中なら残す」と決める場所なので、写しでは意味がない。
const SCREEN_TTL = 300;
const screenCache = new Map();   // name -> { at, text }
const screenFlight = new Map();  // name -> Promise
// ⚠️ 「撮っている最中」に文字を送られたら、その撮影ぶんは捨てる（2026-09-02 レビュー指摘）。
// forgetScreen が写しを消すだけだと、送信前に始まった撮影が**送信後の時刻の写し**として
// 入り込み、120ms後に見に行った judge が送信前の画面で判定する
// （文字は captureHistory で新しいのに、札だけ1回ぶん古い）。世代番号で見分ける。
const screenGen = new Map();     // name -> 世代番号

function captureScreenShared(name) {
  const now = Date.now();
  const hit = screenCache.get(name);
  if (hit && now - hit.at < SCREEN_TTL) return Promise.resolve(hit.text);
  const flying = screenFlight.get(name);
  if (flying) return flying;
  const gen = screenGen.get(name) || 0;
  const p = captureScreen(name).then((text) => {
    // 撮っているあいだに送信などが挟まっていたら、この撮影ぶんは写しにしない。
    // 取れなかった（null）ときも写しにしない＝次は必ず撮り直す
    if (text !== null && (screenGen.get(name) || 0) === gen) {
      screenCache.set(name, { at: Date.now(), text });
    }
    return text;
  }).finally(() => {
    if (screenFlight.get(name) === p) screenFlight.delete(name);
  });
  screenFlight.set(name, p);
  return p;
}

// 1席ぶんの状態を作る。席ごとに同時に走らせるので、この中は直列でよい
// （画面を撮ってからでないと judge が回らない）。
async function seatState(s, deadline) {
  const text = (await captureScreenShared(s.name)) || '';
  const { status, quietMs } = judge(s.name, text);
  // すでに締め切りを過ぎているなら、ここで降りる。待つのをやめた席のために
  // display-message をもう1本起こしても、その結果は誰も使わない
  if (Date.now() > deadline) throw new Error('deadline');
  const info = await paneInfo(s.name);
  const auto = titleOf(info, s.name);
  const label = cleanLabel(s.label);
  const row = {
    name: s.name, window: s.window, status, quietMs,
    // 席が生まれた時刻。読めなかった周は前に読めた値を引き継ぐ（0 に落とすと
    // メモの照合ができなくなり、持ち越しの見張りが1周だけ緩む）
    created: s.created || (lastSeat.get(s.name) || {}).created || 0,
    kind: kindOf(info.cmd), command: info.cmd,
    // 札に出す名前。手で付けた名札があればそちらが勝つ
    title: label || auto,
    // 手で付けた名札（無ければ空）。画面側は「名前を変える」の初期値に使う
    label,
    // Claude Code が書いている自動の題名。名札で隠れても捨てない（席のメニューに出す）
    auto,
    // 始めたときに選んだモデル。選ばずに作った席・アプリの外で作った席は空
    model: s.model,
    // 保護の札（まとめて終わらせるで残す）。一覧が読めなかった周は前の値を引き継ぐ
    keep: s.keep === undefined ? !!(lastSeat.get(s.name) || {}).keep : !!s.keep,
    // いまの許可のしかた（bypass / auto / manual / accept / plan）。
    // 撮ってある画面から読むだけなので、tmux をもう1本起こす必要はない。
    // ⚠️ 読めない周（起動の途中・箱で覆われた・シェルの席）は**前に読めた値を
    //    そのまま出す**。null に落とすと、質問の箱が出るたびに札の印が
    //    ちらちら消える＝「変わった」と誤解させる。席が畳まれれば
    //    forgetSeat で写しごと消える
    perm: permOf(text) || (lastSeat.get(s.name) || {}).perm || null,
    preview: lastMeaningfulLine(text),
    // 文脈の大きさ（トークン）と、最後にステータス行が走った時刻（→ seatCtx）。
    // Claude が動いていない席（シェルに戻った）には出さない
    ctx: kindOf(info.cmd) === 'claude' ? seatCtx(info, s.created || (lastSeat.get(s.name) || {}).created, s.name, status) : null,
    // 上限で止まっている（作業中なら、もう動き出している＝出さない）
    limit: status === 'busy' ? null : limitOf(s.name, text),
  };
  lastSeat.set(s.name, row);
  return row;
}

// 席1つを待つ上限。
// ⚠️ 巡回（1.5秒）より短くすること。長くすると「1席のつまりで全部が遅くなる」が
// 残り、詰まっていない席の札まで巡回に間に合わなくなる（2026-09-02 レビュー指摘）。
const SEAT_MS = 1200;
// 席の一覧そのものにも締め切りを置く。ここが無いと tmux の天井（5秒）＋席の締め切りで
// 画面側の待ち（5秒）を追い越し、締め切りを置いた意味が消える
const LIST_MS = 1200;
// いま見ている画面の読み取りにも締め切り。ここだけ無制限だと、選んでいる席が
// 詰まったときにいちばん見たいものが返ってこない
const PANE_MS = 2500;
const lastSeat = new Map();   // name -> 最後にうまく読めた1行

// Claude Code の席の呼び名（claude-c9 など）→ tmux の席の名前（work2 など）。2026-11-16
// Claude が別の席を内部名で書いたとき、画面がそれを札の「番号・題名」に置き換えるのに使う。
// 正本は ~/.claude/sessions/<pid>.json（name と tmux "work2:@62.%62" が入っている）。
// 終わった席のファイルが残ることがあるので、pid が生きているものだけ採る。3秒ためる
const AGENT_DIR = process.env.TSUMIKI_AGENT_DIR || path.join(os.homedir(), '.claude', 'sessions');   // 試験は別の置き場
let agentCache = { at: 0, map: {} };
function agentNames() {
  if (Date.now() - agentCache.at < 3000) return agentCache.map;
  const map = {};
  let files = [];
  try { files = fs.readdirSync(AGENT_DIR).filter((f) => /^\d+\.json$/.test(f)); } catch (_) {}
  for (const f of files) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(AGENT_DIR, f), 'utf8'));
      const name = String(j.name || '');
      const seat = String(j.tmux || '').split(':')[0];
      if (!/^[A-Za-z0-9_.-]{1,40}$/.test(name) || !NAME_RE.test(seat)) continue;
      try { process.kill(Number(j.pid), 0); } catch (e) { if (e.code !== 'EPERM') continue; }
      map[name] = seat;
    } catch (_) {}
  }
  agentCache = { at: Date.now(), map };
  return map;
}
const staleSeat = new Set();  // いま「前の値でしのいでいる」席（ログを毎周期出さないため）

function forgetScreen(name) {
  screenCache.delete(name);
  screenGen.set(name, (screenGen.get(name) || 0) + 1);
}

// 席そのものが無くなったときの後始末（前の住人の姿を新しい席に持ち越さない）
function forgetSeat(name) {
  memoClose(name);        // メモも「前の住人のもの」にする（消しはしない）
  forgetScreen(name);
  lastSeat.delete(name);
  pausedSeat.delete(name);
  limitSeen.delete(name);
  busySince.delete(name);
}

async function captureHistory(name, lines) {
  if (!NAME_RE.test(name)) return null;
  const r = await tmux(['capture-pane', '-p', '-t', '=' + name + ':', '-S', '-' + Math.max(1, Math.min(2000, lines))]);
  return r.ok ? squeezeBlank(r.out.replace(/\s+$/, '')) : null;
}

// ------------------------------------- 入力欄に出ている「次の指示の下書き」
//
// Claude Code は返答のあと、**入力欄が空のときだけ**「次はこう言うのでは」という
// 下書きを出す。これはプレースホルダとして描かれていて、字は薄い（dim）。
// 本体（v2.1.273）の描画は `renderedPlaceholder = dim(候補)`、
// 受け入れは Tab か → の1手（入力欄に入るだけで、送信はされない）。
//
// ⚠️ ここがこの機能のいちばん危ないところ:
//    「薄い候補」と「本人が Mac で打ちかけて置いていった文」は、字面がまったく同じ。
//    色を捨てて撮る（capture-pane -p）と見分けが付かず、帯を押した拍子に
//    **打ちかけの文を勝手に送ってしまう**。なので色つき（-e）で撮り直して、
//    薄さ（SGR 2）が掛かっているときだけ候補とみなす。
//    読めない・迷ったときは「候補なし」に倒す（帯を出さない＝何も起きない）。
const SUG_MAX = 300;
const RE_ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;
// 入力欄を挟む2本の罫線。⚠️ 会話に名前が付くと上の罫線に名前が入る
// （`────── replace-hello-with-bye ─`・プランを通したあとに実測）。線だけの形しか見ないと
// 入力欄を見失う（候補の帯が出ない・入力欄の見張りが送信を止める）ので、名前入りも受ける
// 行頭から引かれた線だけ（字下げのある線は返答の中の表などの線。反証役の指摘で絞った）
// ⚠️ 線と字が空白なしでくっついた形（`────✔ Update installed…──`）は受けない。描き崩れの跡で、受けると
//    崩れた画面の古い ❯ 行を入力欄と見て見張りが緩む（2026-10-10 反証役）。崩れは redrawSeat で直す
const RE_RULE = /^[─━]{10,}(\s+\S.*?\s+[─━]+)?\s*$/;
const RE_PROMPT = /^❯\s(.*)$/;
// ⚠️ `❯` の後ろは**ノーブレークスペース（U+00A0）**。ふつうの空白で書いた当てはめは
//    いつまでも外れる（実測・2026-09-16。Mac の画面から数字を読むときの罠と同じ）。
//    ついでに \s にも入らないので、先に普通の空白へ均す。
function stripAnsi(s) { return String(s).replace(RE_ANSI, '').replace(/[\u00a0]/g, ' '); }

// その行に「薄い字」（SGR 2）が掛かっているか。
// ⚠️ 文字列の当てはめ（/\x1b\[2m/ など）で済ませない。2か所で足をすくわれる:
//   ・tmux は色をまとめ直して書き出す＝`ESC[2m` ではなく **`ESC[0;2m`** で出てくる（実測）
//   ・`ESC[38;5;2m` は「256色の2番（緑）」であって薄さではない。緩い当てはめだと
//     これを薄さと読み、**本人の打ちかけを候補と勘違いして送ってしまう**
// なので数字を1つずつ読み、拡張色（38/48）が食う数字は飛ばして数える。
function hasDim(s) {
  const re = /\x1b\[([0-9;]*)m/g;
  let m;
  while ((m = re.exec(String(s))) !== null) {
    const ps = m[1].split(';');
    for (let i = 0; i < ps.length; i++) {
      const v = ps[i] === '' ? 0 : Number(ps[i]);
      if (v === 38 || v === 48) {              // 38;5;n（256色）／38;2;r;g;b（24bit）
        if (ps[i + 1] === '5') i += 2;
        else if (ps[i + 1] === '2') i += 4;
        continue;
      }
      if (v === 2) return true;
    }
  }
  return false;
}

// 画面の下にある入力欄（罫線2本に挟まれた帯）の行番号。見つからなければ null。
// ⚠️ 「❯ で始まる行」を下から探す作りにしない。履歴に残っている**自分の発言**も
//    `❯ …` で始まるので、入力欄が空のときに古い発言を拾ってしまう（2026-09-16）。
function inputBox(lines) {
  let bottom = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (RE_RULE.test(stripAnsi(lines[i]))) { bottom = i; break; }
  }
  if (bottom < 1) return null;
  let top = -1;
  for (let i = bottom - 1; i >= 0; i--) {
    if (RE_RULE.test(stripAnsi(lines[i]))) { top = i; break; }
  }
  if (top < 0 || bottom - top < 2) return null;
  return { top, bottom };
}

// 入力欄から送る文を、いまキーを奪っている画面に流し込まないための見張り（2026-09-23）。
//
// ⚠️ 許可の画面（`Do you want to proceed? ❯ 1. Yes …`）が出ているときに文を送ると、
//    入力欄ではなく**許可の画面にキーが入る**。使い捨ての席で「3つ目の案で進めてください」を
//    送ったら、**コマンドが許可されて走った**（実測）。プランの承認画面でも同じく承認された（反証役が実測）。
//
// 決め方は「**ふだんの入力欄（罫線2本＋`❯` の行）が画面の下に見えていなければ止める**」。
// 最初は「選ぶ画面の字（Do you want 等）があれば止める」形で作ったが、①案内の字が折り返すと
// 見逃す（/resume）②履歴に出た字で例外が効いてしまう、の2つで抜けた（反証役）。
// 入力欄が見えている＝キーは入力欄に入る、は画面の形そのものなので、字面より確か。
//
// 例外は、**カーソル（最後の ❯ の行）が「字を打って答える行」に乗っているとき**だけ通す：
//  ・質問パネルの `Type something.`（自分の言葉で書く）…1つだけ選ぶ質問のみ（`[ ]` の付いた
//    複数選ぶ質問は、打って Enter でも印が付かない＝答えにならない。反証役が実測）
//  ・許可の画面で tab を押した `No, and tell Claude what to do differently`（断って指示する）
//  ⚠️ `Yes, and tell Claude what to do next`（許可して書き足す）は通さない。何を打っても許可になる
// ⚠️ キー行の数字（1〜4）はこの見張りを通さない＝答えるための正規の手段なので止めない。
// 返すのは止める理由（止めないときは ''）。理由ごとに本人への言い方を変える（/api/send の BLOCK_MSG）
function choiceOpen(screenText) {
  if (screenText == null) return 'noscreen';
  const lines = String(screenText).replace(/\s+$/, '').split('\n').map(stripAnsi);
  const box = inputBox(lines);
  if (box && /^[❯!](\s|$)/.test(lines[box.top + 1] || '')) {
    // ⚠️ 入力欄が見えていても、ctrl+r の履歴検索が開いていると、送った字は**検索語**になり、
    //    Enter で**検索に当たった昔の指示がそのまま送られる**（反証役が実測）。入力欄の形は
    //    ふだんと同じで、違いは下の罫線より下の `search prompts:` だけ
    const below = lines.slice(box.bottom + 1).join('\n');
    // 狭い幅では `search` と `prompts:` が2行に割れ、あいだに `⏸ manual mode on …` が挟まる（実物）
    if (/\bsearch\b[\s\S]{0,120}?\bprompts:/i.test(below)) return 'search';
    // 入力欄が見えたまま数字を取る「この会話の評価」（1: Bad …）。先頭の数字が評価として取られる。
    // ⚠️ 実物は撮れていない（出し方が分からない）。字が出ていたら止める
    if (/How is Claude doing this session/i.test(lines.slice(-15).join('\n'))) return 'survey';
    return '';
  }
  let cur = '';
  for (let i = lines.length - 1; i >= 0; i--) if (/^\s*❯/.test(lines[i])) { cur = lines[i]; break; }
  if (/❯\s*\d+\.\s*Type something\.?\s*$/.test(cur)) return '';
  if (/❯\s*\d+\.\s*No, and tell Claude what to do differently/.test(cur)) return '';
  // /login の「Paste code here if prompted >」＝ブラウザで出たコードを貼る欄。下の `Esc to cancel` で
  // 選ぶ画面と取り違えて、コードを送れなかった（2026-10-02 実物）。ここは字を打つのが正しい答え
  if (/Paste code here if prompted/i.test(lines.slice(-6).join('\n'))) return '';
  // カーソルが番号の行に乗っている＝選ぶ画面。そうでなければ入力欄を見失っただけ
  // （Mac 側に長い書きかけがあって上の罫線が画面の外に出た、など）
  return /❯\s*\d+\./.test(cur) || /Esc to|Enter to/i.test(lines.slice(-6).join('\n')) ? 'choice' : 'nobox';
}

const BLOCK_MSG = {
  choice: '確認の画面が出ています。キー行で答えてから送ってください',
  search: 'Mac で履歴の検索（ctrl+r）が開いています。esc で閉じてから送ってください',
  survey: 'Mac に評価のアンケートが出ています。キー行で答えるか esc で閉じてから送ってください',
  nobox: 'Mac の入力欄が画面に見つかりません（Mac 側に長い書きかけがある等）。Mac の画面を確かめてください',
  noscreen: 'Mac の画面を読めませんでした。少し待ってから送り直してください',
  draft: 'Mac の入力欄に書きかけ（または ! のシェルモード）があります',
  shell: 'この席は Claude が動いていません',
};

// Mac 側の入力欄に本人の打ちかけ（薄くない字）があるか。hold の指示文だけが使う
// ＝打ちかけの後ろに足されて、続く Enter で打ちかけごと送られる事故を防ぐ（2026-09-30 反証役）。
// 薄い字は Claude Code の入力の候補で、打つと置き換わるので打ちかけに数えない（実測）
// ⚠️ 行ごとに hasDim を見るだけでは足りない（2回目の反証役）:
//   ・tmux は属性が変わるときだけ色を書き出す＝折り返した候補の2行目は頭に ESC[2m が無い
//   ・1行に「本人の字」と「薄い案内」が混ざる（`/review [pr-number]` など）と、行のどこかが
//     薄いだけで打ちかけを見逃す
//   なので入力欄の帯を1本の流れとして読み、薄さの状態を持ち越しながら「薄くない字」だけを拾う。
// ⚠️ `!`（シェルモード）の入力欄は空でも止める。送るとシェルのコマンドとして走る
function nonDimLines(rawLines) {
  let dim = false;
  return rawLines.map((line) => {
    let out = '';
    const re = /\x1b\[([0-9;]*)m|\x1b\[[0-9;?]*[A-Za-z]|([\s\S])/g;
    let m;
    while ((m = re.exec(String(line))) !== null) {
      if (m[2] !== undefined) { if (!dim) out += m[2]; continue; }
      if (m[1] === undefined) continue;             // 色以外の制御は読み飛ばす
      const ps = m[1].split(';');
      for (let i = 0; i < ps.length; i++) {
        const v = ps[i] === '' ? 0 : Number(ps[i]);
        if (v === 38 || v === 48) {                  // 拡張色が食う数字は飛ばす（hasDim と同じ）
          if (ps[i + 1] === '5') i += 2;
          else if (ps[i + 1] === '2') i += 4;
          continue;
        }
        if (v === 0 || v === 22) dim = false;
        else if (v === 2) dim = true;
      }
    }
    return out.replace(/[\u00a0]/g, ' ');
  });
}

async function hasDraft(name) {
  const r = await tmux(['capture-pane', '-e', '-p', '-t', '=' + name + ':', '-S', '-20']);
  if (!r.ok) return true;                           // 読めない＝あるものとして止める
  const raw = r.out.replace(/\s+$/, '').split('\n');
  const box = inputBox(raw);
  if (!box) return true;
  if (/^!/.test(stripAnsi(raw[box.top + 1] || ''))) return true;   // シェルモード
  // 貼り付け・画像の札は、薄く描かれていても中身は本人の打ちかけ
  if (/\[(Pasted text|Image) #\d+/.test(raw.slice(box.top + 1, box.bottom).map(stripAnsi).join(' '))) return true;
  const plain = nonDimLines(raw.slice(box.top, box.bottom)).slice(1);
  for (let j = 0; j < plain.length; j++) {
    const t = (j === 0 ? plain[j].replace(/^❯\s?/, '') : plain[j]).trim();
    if (t) return true;
  }
  return false;
}

async function readSuggestion(name, screenText) {
  if (!NAME_RE.test(name)) return null;
  // まず色なしの写し（もう撮ってある）で当たりを付ける。入力欄が空なら撮り直さない
  // ＝ふだんの1.5秒ごとの巡回に tmux を1本も足さない
  // ⚠️ 末尾の空行を先に落とす。画面は下に空行を抱えていることがあり、
  //    そのまま20行だけ見ると入力欄が窓から外れる（実測・2026-09-16）
  const flat = String(screenText || '').replace(/\s+$/, '').split('\n').slice(-20);
  const box0 = inputBox(flat);
  if (!box0) return null;
  const m0 = RE_PROMPT.exec(stripAnsi(flat[box0.top + 1] || ''));
  if (!m0 || !m0[1].trim()) return null;
  const r = await tmux(['capture-pane', '-e', '-p', '-t', '=' + name + ':', '-S', '-20']);
  if (!r.ok) return null;
  const raw = r.out.split('\n');
  const box = inputBox(raw);
  if (!box) return null;
  const first = raw[box.top + 1] || '';
  const m = RE_PROMPT.exec(stripAnsi(first));
  if (!m || !m[1].trim()) return null;
  if (!hasDim(first)) return null;                  // 薄くない＝本人の打ちかけ。触らない
  let text = m[1];
  for (let j = box.top + 2; j < box.bottom; j++) {  // 折り返した続き（薄いあいだだけ）
    const next = stripAnsi(raw[j]).trim();
    if (!next || !hasDim(raw[j])) break;
    text += next;
  }
  text = text.trim();
  return text ? text.slice(0, SUG_MAX) : null;
}

// ------------------------------------------------------- 状態の判定ロジック

// 「返答待ち」= エージェントが許可や選択を求めて止まっている画面の特徴
const WAITING_RE = new RegExp(
  [
    'Do you want',
    'Do you trust',
    '❯\\s*1\\.',
    '\\(y/n\\)',
    '\\[y/N\\]',
    '\\[Y/n\\]',
    '1\\. Yes',
    'Yes, and',
    'Allow this',
    'Approve\\?',
    'Press Enter to continue',
    'Waiting for your input',
  ].join('|'),
  'i'
);

// 「作業中」= 実行中スピナー等の特徴
const BUSY_RE = /esc to interrupt|⠋|⠙|⠹|⠸|⠼|⠴|⠦|⠧|⠇|⠏/;

// 「中断」= **あなたが hold を押して、そのまま置いてある席**（2026-09-04 に作り直し）。
//
// 前は画面の字（`Interrupted` / `⏸ 中断しました`）を読んで自動で立て、文字を送るか
// 動き出したら自動で降ろしていた。やめた理由＝**印が勝手に増えたり消えたりする**。
// 欲しかったのは「自分で立てて、自分で降ろす付箋」だけだったので、そこまで削った。
//   ・画面の字は**もう見ない**（PAUSED_RE も消音のしくみも消した）
//   ・文字を送っても、動き出しても、**降りない**
//   ・降りるのは `POST /api/pause {on:false}`（画面の unhold）か、席が無くなったときだけ
// ⚠️ tmux の**中**には何も送らない。止めるのも続けるのも自分でやる。
//    札が変えるのは「縁が青いか」と「まとめて終わらせるで残るか」の2つだけ。
// 正本は席に書いた HOLD_OPT で、この Set はその写し（一覧を取るたびに合わせ直す）。
const pausedSeat = new Set();     // 中に名前がある＝中断の札が立っている席

// 「番号で答える質問」＝ 本文に選択肢を書いて、数字だけ返してもらう聞きかた。
// 共通ルール（~/.claude/CLAUDE.md）で、選択パネル（AskUserQuestion）は使わずに
// こう聞くと決めてあるので、返答待ちのほとんどはこの形になる。ところがこれは
// Claude Code 自身が出す選択肢の枠ではないため、上の WAITING_RE には
// ひとつも引っかからず、札も通知も出ていなかった（2026-09-01 実機で確認）。
// 手がかりは2つとも、そのルールで必ず書くと決まっている言い回し。
//
// ⚠️ 後半は2回書き直している（2026-09-02）。前の形
//    `(数字|番号)(だけ|のみ)?[をでは]?(返|送)し` は、**当たりすぎと取りこぼしを同時に**
//    やっていた。
//    ・当たりすぎ：質問かどうかを見ていないので、ただの説明文に当たる。
//      「この関数はエラー番号を返します」「注文番号を返しました」「番号は返しません」
//      「行番号を返してください」（＝こちらが出した頼みごとの文面）が全部当たり、
//      処理が終わって静かになった席がオレンジの「返答待ち」で残っていた。
//    ・取りこぼし：肝心の共通ルールの実文面「番号だけをチャット欄に返してください」は
//      [をでは]? が助詞1字しか許さないため **当たらなかった**。
//    直した形は2つとも要求する＝①「だけ／のみ」で数字だけを求めていること
//    ②「〜してください／してね」と依頼で言い切っていること。これで説明文が落ちる。
//    「チャット欄に数字だけ返してください」の語順違いも拾う。
//    実測：狙いの言い回し10件を全部拾い、誤判定の11件を全部落とす。
//    いま動いている席の実画面（履歴400行×6席）でも、当たっていた12行のうち
//    誤判定の1行だけが落ち、拾いたい行は落ちないことを確かめた。
const ASK_NUM = {
  num: '(数字|番号)',
  only: '(だけ|のみ)',
  // 「だけ」と動詞のあいだに入りうる短い挿入（「を」「で」・チャット欄・（例: 1）など）。
  // ⚠️ 句点と改行は越えない＝別の文とつながって誤判定するのを防ぐ
  gap: '[^。\\n]{0,10}',
  // 「数字だけ」と一緒に使う動詞。ここは広く取ってよい（「だけ／のみ」が門番になる）
  vOnly: '(返して|送って|返信して|送信して|返答して|答えて|教えて|入力して|書いて|打って|お答え|お返事|お知らせ)',
  // 「だけ」が無くても質問と分かる動詞だけを、こちらに置く。
  // ⚠️ 返す・送るは入れない（「行番号を返してください」のような**頼みごと**に当たるため）
  vAsk: '(お答え|お返事|お知らせ|答えて)',
  end: '(ください|下さい|くれ|ね|もらえ|ほしい|欲しい|$)',
};
const ASK_NUM_RE = new RegExp([
  'ほかの案（自由に書いてください）',
  ASK_NUM.num + ASK_NUM.only + ASK_NUM.gap + ASK_NUM.vOnly + '\\s*' + ASK_NUM.end,
  '(チャット欄|この欄|ここ)[にへ]' + ASK_NUM.gap + ASK_NUM.num + ASK_NUM.only + '?' + ASK_NUM.gap + ASK_NUM.vOnly + '\\s*' + ASK_NUM.end,
  ASK_NUM.num + '(を|で|は)?' + ASK_NUM.vAsk + '\\s*' + ASK_NUM.end,
  // 「だけ」が無い言い回し（2026-11-06）：「番号を返してください」「ここに数字を送ってください」。
  // ⚠️ 返す・送るを許すのは**直前が行頭・句読点・かっこ・コロンのときだけ**（空白と「に／へ」は拾いすぎるので外した。反証役の指摘）。「行番号を返して」
  // 「電話番号を返して」「注文の番号を返して」（複合語・の）は、ふつうの頼みごとなので落とす。
  // 結びは「ください」だけ（「ね」「文末」は入れない）
  '(^|[、。「（(：:])' + ASK_NUM.num + 'を(返|送)(して|信して)(ください|下さい)',
].join('|'), 'm');

// ⚠️ 端末は桁で折り返すので、長い文の途中に**本物の改行**が入る（2026-09-02 実測）。
//   「…あああああ番号\nだけをチャット欄に返してください。」
// このままだと「番号」と「だけ」が離れて当たらない。空白と改行を取り払った文字列でも
// 試して、折り返しで割れたぶんを拾い直す。
function asksNumber(text) {
  return ASK_NUM_RE.test(text) || ASK_NUM_RE.test(text.replace(/[\s　]+/g, ''));
}

// ⚠️ 画面の下のほうに出ているときだけ数える。答えたあとも字はしばらく画面に
// 残るので、画面ぜんぶを見ると「答えたのに返答待ちのまま」になる。新しい
// やり取りが積まれて上へ押し出されたら、もう待っていないと見なす。
// 16行なのは実測から：51桁の画面だと、選択肢4つが折り返された質問でも
// 「ほかの案（…）」から画面の末尾まで10行ほどに収まる（2026-09-01）
const ASK_NUM_TAIL = 16;

function tailLines(text, n) {
  const lines = text.split('\n');
  return lines.slice(-n).join('\n');
}

const prev = new Map(); // name -> { tail, changedAt }

// リサイズした直後は、枠線も折り返しも引き直されて画面の文字が丸ごと変わる。
// これを「動いた」と数えると、幅が変わるたびに「作業中」に戻ってしまう。
// 画面を見ている席にだけ桁数を送る作りなので、**選んでいる席だけ**が巻き添えになる：
//   ・iPhone(51桁) と iPad(101桁) で同じ席を開くと、1.5秒ごとに幅が往復し、
//     その席は永久に「作業中」＝札も戻らず「作業中と中断を残して終わらせる」でも片付かない
//   ・1台でも、絵つきの質問で 120桁に広げて戻すたびに数秒つかまる
// （2026-09-01 実測：幅を1回変えるだけで idle → busy / quietMs 0 になった）
// だからリサイズから RESIZE_GRACE_MS のあいだの変化は、静かさの計算に入れない。
// 本当に動いているものはスピナー（BUSY_RE）が拾うので、見落としにはならない。
const RESIZE_GRACE_MS = 2000;

// 1席ぶんの札を、席そのものから読む（写しも合わせ直す）。
// 読めなかったとき＝席がもう無いか tmux が答えないときは、写しを信じて
// **残す側に倒す**。消えるより、消えないほうが軽い
async function isHeld(name) {
  if (!NAME_RE.test(name)) return false;
  const r = await tmux(['display-message', '-p', '-t', '=' + name + ':', `#{${HOLD_OPT}}`]);
  if (!r.ok) return pausedSeat.has(name);
  const on = r.out.trim() === '1';
  if (on) pausedSeat.add(name); else pausedSeat.delete(name);
  return on;
}

// 保護の札を席そのものから読む。tmux が答えないときは**残す側に倒す**（上の isHeld と同じ考え）。
// ⚠️ 席がもう無いときは tmux が空で返す＝false。killmany では先に captureScreen がはじくので害はない
async function isKept(name) {
  if (!NAME_RE.test(name)) return false;
  const r = await tmux(['display-message', '-p', '-t', '=' + name + ':', `#{${KEEP_OPT}}`]);
  if (!r.ok) return true;
  return r.out.trim() === '1';
}

function judge(name, text) {
  const now = Date.now();
  const tail = text.slice(-4000);
  const before = prev.get(name);
  const afterResize = now - (resizedAt.get(name) || 0) < RESIZE_GRACE_MS;
  // サーバを入れ替えた直後は、どの席も「初めて見る」＝動いているか止まっているかの
  // 手がかりが無い。そこは**わざと作業中に倒す**（changedAt を now にする）。
  // 引き換えに起動から5秒は全席が作業中に見えて片付けが効かないが、逆に倒すと
  // 「動いている席が待機に見え、まとめて片付けで消える」になる。
  // 消せないほうが、消えるより軽い（2026-09-01 両方試して、こちらを採った）
  if (!before) prev.set(name, { tail, changedAt: now });
  // 中身は新しいものに入れ替えるが、「いつ動いたか」は据え置く＝時計を戻さない
  else if (before.tail !== tail) {
    prev.set(name, { tail, changedAt: afterResize ? before.changedAt : now });
  }
  const changedAt = (prev.get(name) || { changedAt: now }).changedAt;
  const quietMs = now - changedAt;

  const screen = text.slice(-3000);
  // 中断の札は**いちばん強い**。unhold を押すまで、画面が何をしていても中断のまま出す
  // （手で立てた付箋なので、こちらが降ろすまで剥がれないのが正しい）
  if (pausedSeat.has(name)) return { status: 'paused', quietMs };

  if (WAITING_RE.test(screen)) return { status: 'waiting', quietMs };
  // 番号で答える質問より、スピナーのほうが強い。答えた直後は Claude が動き出す
  // のに、質問の字はまだ画面に残っている＝そこは「作業中」と出したい
  if (BUSY_RE.test(screen)) return { status: 'busy', quietMs };
  if (asksNumber(tailLines(text, ASK_NUM_TAIL))) return { status: 'waiting', quietMs };
  if (quietMs < 5000) return { status: 'busy', quietMs };
  return { status: 'idle', quietMs };
}

// ------------------------------------------------- 上限で止まった席（2026-10-22）
//
// 枠を使い切ると、席の画面に次の1行が出て止まる（文言は本体 2.1.308 の中で確かめた）：
//   You've hit your session limit · resets 8:30pm (Asia/Tokyo)
//   You've hit your weekly limit · resets Oct 25, 9pm (Asia/Tokyo)
// 名前の部分は session / weekly / Opus / Sonnet / Fable limit のどれか。
// 今までの判定はこれを拾わず、ただの「待機」に見えていた＝いつ戻るのか分からない。
// ・画面の下の LIMIT_TAIL 行にあるときだけ数える（答えのあとに残った字で立ちっぱなしにしない）
// ・端末の幅で折り返されるので、行をつないでから探す（番号の質問と同じ手当て）
// ・リセット時刻を過ぎたら降ろす（もう打てば動く）
const LIMIT_TAIL = 20;
// 名前が付かない形（`You've hit your limit`）・usage credit limit・team's shared budget・
// monthly spend limit なども本体にある（2.1.308）。種類が分からないものは kind='other'。
const LIMIT_KIND_RE = /your (session|weekly|Opus|Sonnet|Fable) limit/i;
const LIMIT_RESET_RE = /resets\s+((?:[A-Z][a-z]{2}\s+\d{1,2},?\s+(?:at\s+)?)?\d{1,2}(?::\d{2})?\s*[ap]m)/i;
const LIMIT_HEAD_RE = /^[\s│|]*(?:[⎿●✻⏺*>·•-]\s*)*You(?:'|’)ve (?:hit|reached) your /;
// 行の後ろにこれがあれば、その後に返事が進んでいる（古い上限の行が画面に残っているだけ）
const LIMIT_AFTER_RE = /^[\s│|]*(?:[⏺●]\s|✻\s.*\bfor\s+\d)/;
const LIMIT_NOTIME_MS = 5 * 60 * 1000;   // 時刻も終わりも分からない上限は、これだけで降ろす
const limitSeen = new Map();             // 席 → { sig, at }（時刻が読めない上限を最初に見た時刻）
const MON = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

// "8:30pm" / "Oct 25, 9pm" → その時刻（ms）。この Mac の時計（Asia/Tokyo）で読む
function parseResetTime(t, now) {
  const m = /^(?:([A-Za-z]{3})\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*([ap]m)$/i.exec(String(t).trim());
  if (!m) return null;
  let h = Number(m[3]) % 12;
  if (/pm/i.test(m[5])) h += 12;
  const min = Number(m[4] || 0);
  const d = new Date(now);
  if (m[1]) {
    const mon = MON[m[1].toLowerCase()];
    if (mon === undefined) return null;
    const c = new Date(d.getFullYear(), mon, Number(m[2]), h, min, 0, 0);
    // 年をまたぐ（12月に「Jan 2」）
    if (c.getTime() < now - 180 * 86400 * 1000) c.setFullYear(c.getFullYear() + 1);
    return c.getTime();
  }
  const c = new Date(d.getFullYear(), d.getMonth(), d.getDate(), h, min, 0, 0).getTime();
  // 時刻だけのとき：今日のその時刻が6時間以上前なら「明日の」（23時に出た「2am」）。
  // 6時間以内の過去なら、そのリセットはもう過ぎた（5時間枠の幅より長く取ってある）
  if (c <= now && now - c >= 6 * 3600 * 1000) return c + 86400 * 1000;
  return c;
}

function limitOf(name, text) {
  // 行の頭（字下げと ⎿ ● などの印のあと）から始まるものだけ。Claude の返事の本文で
  // この文言を話題にしているとき（まさにこの機能の話など）に立てないため。
  // 折り返しで割れた時刻も拾えるよう、見つけた行と続く2行をつないでから読む
  const lines = tailLines(text, LIMIT_TAIL).split('\n');
  let joined = null;
  for (let i = lines.length - 1; i >= 0 && joined === null; i--) {
    if (!LIMIT_HEAD_RE.test(lines[i])) continue;
    // 行より後に新しい出力がある＝返事が進んだ（別のモデルで続けた等）。古い行は出さない
    if (lines.slice(i + 1).some((l) => LIMIT_AFTER_RE.test(l))) { limitSeen.delete(name); return null; }
    const j = lines.slice(i, i + 3).map((l) => l.trim()).join(' ');
    // 上限の話の行か（「limit」か「budget」が頭のほうにある）
    if (!/\b(limit|budget)\b/i.test(j.slice(0, 120))) continue;
    joined = j;
  }
  if (joined === null) { limitSeen.delete(name); return null; }
  const km = LIMIT_KIND_RE.exec(joined);
  const kind = km ? km[1].toLowerCase() : 'other';
  const now = Date.now();
  const rm = LIMIT_RESET_RE.exec(joined);
  let resetsAt = rm ? parseResetTime(rm[1], now) : null;
  // 時刻が読めなかったら、ステータス行の写し／oauth で分かっている枠の時刻で補う。
  // 補った時刻が過去なら、前の枠の話＝捨てる（本物の上限を消さない）
  if (!resetsAt && usageCache.value && (kind === 'session' || kind === 'weekly')) {
    const b = kind === 'session' ? usageCache.value.session : usageCache.value.week;
    const t = b && b.resetsAt ? Date.parse(b.resetsAt) : NaN;
    if (isFinite(t) && t > now) resetsAt = t;
  }
  if (resetsAt && resetsAt <= now) { limitSeen.delete(name); return null; }   // もう戻っている
  if (!resetsAt) {
    // 時刻も終わりも分からない。最初に見てから数分で降ろす（行が残っていても出し続けない）
    const sig = kind + '|' + joined;
    let seen = limitSeen.get(name);
    if (!seen || seen.sig !== sig) { seen = { sig, at: now }; limitSeen.set(name, seen); }
    if (now - seen.at > LIMIT_NOTIME_MS) return null;
  } else limitSeen.delete(name);
  return { kind, resetsAt: resetsAt || null };
}

// ------------------------------------------------- 許可のしかた（permission mode）
//
// Claude Code は入力欄のすぐ下に、いまの許可のしかたを1行で出している。
//   ⏵⏵ bypass permissions on (shift+tab to cycle)
//   ⏵⏵ auto mode on          / ⏸ manual mode on
//   ⏵⏵ accept edits on       / ⏸ plan mode on
// この行を読めば、その席が「聞かずにやる」状態なのかが分かる。
// tmux にキーを送るだけで切り替えられる（shift+tab ＝ tmux のキー名 BTab）。
//
// ⚠️ 順ぐりの輪は席によって長さが違う（2026-09-08 実測）。
//   ・bypass 付きで起動した席（このアプリが作る席）… 5つ
//       bypass → auto → manual → accept → plan → bypass …
//   ・素の `claude` で起動した席 … 4つ（**bypass が輪に入らない**）
//       auto → manual → accept → plan → auto …
//   だから「◯回押せば着く」と数えない。1回ずつ押して画面を読み、
//   一周して元に戻ったら「この席にその段はない」と判断する（→ setPermMode）。
//
// ⚠️ 核になる字だけを見て、最後に当たった行を採る。この字は Claude の返事の
//   本文にも出うる（まさにこの機能の話をしているときなど）。状態の行は必ず
//   画面のいちばん下にあるので、後ろから探せば本文に釣られない。
const PERM_RE = [
  ['bypass', /bypass permissions on/],
  ['auto',   /auto mode on/],
  ['manual', /manual mode on/],
  ['accept', /accept edits on/],
  ['plan',   /plan mode on/],
];
const PERM_MODES = PERM_RE.map((x) => x[0]);

// 画面から、いまの許可のしかたを読む。読めなければ null
// （Claude が動いていない席・起動の途中・箱で覆われているとき）
function permOf(text) {
  if (!text) return null;
  const lines = String(text).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    for (const [key, re] of PERM_RE) if (re.test(l)) return key;
  }
  return null;
}

// 許可のしかたを目当ての段まで回す。**1回押すごとに画面を読み直す**。
// 戻り値 { ok, mode, error }
async function setPermMode(name, target) {
  const start = permOf(await captureScreen(name));
  if (!start) return { ok: false, mode: null, error: 'いまの許可のしかたが読めません（Claude が動いていない席かもしれません）' };
  if (start === target) return { ok: true, mode: start };
  // 輪はいちばん長くて5つ。一周ぶんに1つ足した回数で必ず打ち切る
  for (let i = 0; i < 6; i++) {
    const r = await tmux(['send-keys', '-t', '=' + name + ':', '--', 'BTab']);
    if (!r.ok) return { ok: false, mode: start, error: r.err.slice(0, 200) };
    // 端末が描き直すのを待つ。待たずに読むと1つ前の字が残っていて、
    // 「効かなかった」と勘違いしてもう1回押す＝行き過ぎる
    await sleep(PERM_STEP_MS);
    const now = permOf(await captureScreen(name));
    if (now === target) return { ok: true, mode: now };
    // 読めない周が続くのは、押した先が想定と違う（箱が出た等）ということ。
    // これ以上押すと戻せなくなるので、その場で降りる
    if (!now) return { ok: false, mode: null, error: '画面が読めなくなったので止めました' };
    // 一周して出発点に帰ってきた＝この席の輪に目当ての段は無い。
    // 位置は元どおりなので、押した跡は残らない
    if (now === start) {
      return { ok: false, mode: start,
        error: target === 'bypass'
          ? 'この席はバイパスに切り替えられません（普通の許可つきで起動した席です）'
          : 'この席には「' + target + '」がありません' };
    }
  }
  return { ok: false, mode: permOf(await captureScreen(name)), error: '切り替えられませんでした' };
}

// 押してから画面を読むまでの待ち。短いと1つ前の字を読んでしまう
const PERM_STEP_MS = 220;
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

// /login の直後に出る「Select login method:」で 1（Claude account with subscription）を押す。
// 本人が毎回手で押していた答えを代わりに押すだけ。判定は lib/auth.js の loginMethodOpen。
// ⚠️ Claude が作業中だと /login は順番待ちになり、方法の画面は作業が終わってから開く
//    （反証役が実測）。なので iPhone 側がURLを待つのと同じ90秒まで見張る。出なければ何もしない
// ⚠️ 1つの席に見張りは1本だけ。2本走ると2本とも '1' を打ち、貼る欄に 1 が混ざることがある（実測）
const LOGIN_WATCH_MS = 90 * 1000;
const loginWatch = new Set();
async function pickLoginMethod(name) {
  if (loginWatch.has(name)) return;
  loginWatch.add(name);
  try {
    const until = Date.now() + LOGIN_WATCH_MS;
    while (Date.now() < until) {
      await sleep(500);
      const r = await tmux(['capture-pane', '-p', '-t', '=' + name + ':']);
      if (!r.ok) continue;
      // URLと貼る欄まで進んだ（本人が手で押した等）＝もう押さない
      if (AUTH.findLoginUrl(r.out) && /Paste code here/i.test(r.out)) return;
      if (!AUTH.loginMethodOpen(r.out)) continue;
      const k = await tmux(['send-keys', '-t', '=' + name + ':', '-l', '--', '1']);
      console.log(`login ${name} 方法の画面で 1 を押した${k.ok ? '' : '（失敗）'}`);
      forgetScreen(name);
      return;
    }
    console.log(`login ${name} 方法の画面が90秒出なかった（押さない）`);
  } finally {
    loginWatch.delete(name);
  }
}

function lastMeaningfulLine(text) {
  const lines = text.split('\n').map((l) => l.replace(/\s+$/, ''));
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i].trim();
    if (l && !/^[│─╭╮╰╯>❯$%#\s]*$/.test(l)) return l.slice(0, 60);
  }
  return '';
}

// ------------------------------------------ 添えるファイル（画像・PDF・そのほか何でも）の置き場

const UPLOAD_DIR = path.join(CONF_DIR, 'uploads');
const KEEP_DAYS = 7;
// 1件あたりの上限。PDF は写真より重くなりがちなので 20MB まで見る
// （画面側 index.html の MAX_ATT と揃えること）
const MAX_UPLOAD = 20 * 1024 * 1024;

// 拡張子はファイル名ではなく中身で判定する
function sniffUpload(b) {
  if (b.length < 12) return null;
  if (b.slice(0, 5).toString('ascii') === '%PDF-') return 'pdf';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'jpg';
  if (b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (b.slice(0, 6).toString('ascii') === 'GIF87a' || b.slice(0, 6).toString('ascii') === 'GIF89a') return 'gif';
  if (b.slice(0, 4).toString('ascii') === 'RIFF' && b.slice(8, 12).toString('ascii') === 'WEBP') return 'webp';
  if (b.slice(4, 8).toString('ascii') === 'ftyp') {
    const brand = b.slice(8, 12).toString('ascii');
    if (/^(heic|heix|hevc|mif1|msf1|avif)$/.test(brand)) return 'heic';
  }
  return null;
}

// 画面から届いた元のファイル名を、置き場の名前に使える形にする。
// ⚠️ パスは入力欄に「パス 本文」の形で入り、［添付］の置き換えも \S+ で切る＝空白を残すと壊れる。
//    空白・記号は _ に、/ や .. で外に出られないように文字・数字・-_ だけ残す（日本語は残す）
function uploadName(raw) {
  const s = String(raw || '').normalize('NFC').split(/[\\/]/).pop();
  const dot = s.lastIndexOf('.');
  const ext = dot > 0 ? s.slice(dot + 1).toLowerCase() : '';
  // 60字は「字」で数える（.slice だと 𠮷 などの字が半分に割れて名前に � が入る）。切った後の端の _ も落とす
  const base = Array.from((dot > 0 ? s.slice(0, dot) : s)
    .replace(/[^\p{L}\p{N}_-]+/gu, '_').replace(/^_+|_+$/g, '')).slice(0, 60).join('').replace(/_+$/, '');
  return { base, ext: /^[a-z0-9]{1,12}$/.test(ext) ? ext : '' };
}

// 置きっぱなしを溜めない。古いものは消す
function pruneUploads() {
  try {
    const limit = Date.now() - KEEP_DAYS * 24 * 3600 * 1000;
    for (const f of fs.readdirSync(UPLOAD_DIR)) {
      const full = path.join(UPLOAD_DIR, f);
      if (fs.statSync(full).mtimeMs < limit) fs.unlinkSync(full);
    }
  } catch (e) { /* 無ければ何もしない */ }
}

// ------------------------------------------------------------ サムネイル
//
// 一覧に並ぶ絵を、名前だけでなく**中身で**選べるようにするための小さな写し。
// ⚠️ 元の絵をそのまま <img> に渡してはいけない。置き場には200KB超のスクショが
//    320枚あり、一覧を開いただけで数十MBを電波で引くことになる（出先で開けない）。
//    ここで 160px に落としたものを作り置きし、それを配る。
//
// 作るのは macOS の sips（画像を変換する標準の道具）。Node に画像の道具は無い。
// 失敗したら黙って元の絵を返す＝サムネイルが出ないだけで、一覧は必ず動く。
const THUMB_DIR = path.join(CONF_DIR, 'thumbs');
const THUMB_PX = 160;
const THUMB_KEEP = 800;          // これを超えたら古いものから捨てる
const SIPS = '/usr/bin/sips';
// sips が読める絵だけ。svg は sips が扱えないが、そもそも軽いので元のまま配る
const THUMBABLE_RE = /\.(png|jpe?g|gif|webp|heic)$/i;

let thumbRunning = 0;            // 同時に走らせる sips の数（Mac を占有させない）
const THUMB_MAX_PARALLEL = 3;
const thumbWaiting = [];

function thumbSlot() {
  if (thumbRunning < THUMB_MAX_PARALLEL) { thumbRunning++; return Promise.resolve(); }
  return new Promise((resolve) => thumbWaiting.push(resolve));
}

function thumbRelease() {
  const next = thumbWaiting.shift();
  if (next) next();               // 待っている人にそのまま席を渡す（数は変えない）
  else thumbRunning--;
}

// 元の絵が差し替わったら別の写しになるよう、名前に更新時刻と大きさを混ぜる
function thumbPath(real, st) {
  const key = crypto.createHash('sha1')
    .update(real + ':' + Math.round(st.mtimeMs) + ':' + st.size).digest('hex').slice(0, 32);
  const jpeg = /\.(jpe?g|heic)$/i.test(real);
  return { file: path.join(THUMB_DIR, key + (jpeg ? '.jpg' : '.png')), jpeg };
}

function pruneThumbs() {
  try {
    const files = fs.readdirSync(THUMB_DIR)
      .map((f) => { const full = path.join(THUMB_DIR, f);
                    return { full, at: fs.statSync(full).mtimeMs }; })
      .sort((a, b) => b.at - a.at);
    for (const f of files.slice(THUMB_KEEP)) fs.unlinkSync(f.full);
  } catch (e) { /* 無ければ何もしない */ }
}

// iCloud は「ストレージを最適化」で、本体をクラウドだけに置いて手元から消す。
// 見かけの大きさは残るが実ブロック数が 0 になり、**読もうとすると EDEADLK
// （Unknown system error -11）で失敗する**。降りてくるのを待ってはくれない。
// 2026-09-04 の実測：置き場 1417件のうち 1299件（92%）がこの状態だった。
// ＝ここを通さないと、一覧の絵も、これまでのプレビューも、9割は開けない。
//
// ⚠️ 同期の fs 呼び出しは使わない（このフォルダで固まると全部止まる）。
//    brctl に頼んだあとも、降りきるまでは短い間隔で見に行く。
const BRCTL = '/usr/bin/brctl';
const LOCALIZE_WAIT_MS = 6000;

async function ensureLocal(real, st) {
  if (!st || st.blocks !== 0 || st.size === 0) return true;   // もう手元にある
  try {
    await new Promise((resolve, reject) => {
      execFile(BRCTL, ['download', real], { timeout: 15000 },
        (err) => (err ? reject(err) : resolve()));
    });
  } catch (e) {
    return false;   // brctl が無い・断られた。呼び手は元のまま進んで、失敗を受ける
  }
  // brctl は「頼んだ」だけで戻ることがある。降りるまで待つが、待ちすぎない
  const until = Date.now() + LOCALIZE_WAIT_MS;
  while (Date.now() < until) {
    try {
      const s2 = await fsp.stat(real);
      if (s2.blocks !== 0) return true;
    } catch (e) { return false; }
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

// 写しを作って、その場所を返す。作れなければ null（呼び手は元の絵を配る）
async function makeThumb(real, st) {
  const { file, jpeg } = thumbPath(real, st);
  try { await fsp.access(file); return file; } catch (e) { /* まだ無い */ }
  await thumbSlot();
  try {
    // 一覧の絵のために大物まで降ろさない。小さいものだけ取りに行く
    if (st.size <= 20 * 1024 * 1024 && !(await ensureLocal(real, st))) return null;
    await fsp.mkdir(THUMB_DIR, { recursive: true, mode: 0o700 });
    // 作りかけを配らないよう、別名で書いてから置き換える
    const tmp = file + '.' + crypto.randomBytes(3).toString('hex') + '.tmp';
    await new Promise((resolve, reject) => {
      execFile(SIPS, ['-Z', String(THUMB_PX), '-s', 'format', jpeg ? 'jpeg' : 'png',
        '--out', tmp, real], { timeout: 8000 }, (err) => (err ? reject(err) : resolve()));
    });
    await fsp.rename(tmp, file);
    pruneThumbs();
    return file;
  } catch (e) {
    return null;
  } finally {
    thumbRelease();
  }
}

// -------------------------------------------------------------- プレビュー

// 見せてよい置き場は iCloud Drive の Kodai の中の**2つだけ**（PREVIEW_TOPS）。
//   04_つみきリモート制作物 … やり取りで作った物の受け取り口（本業の物も入るので屋号の外・2026-09-27 本人が決めた）
//   00_Tsumiki             … 屋号の持ちもの（ロゴ・名刺・書類ひな形・IG投稿）
// rel は Kodai からの相対（`04_つみきリモート制作物/…`）。実体は iCloud Drive なので、
// アプリで見るのと iPhone のファイルアプリで見るのが同じ場所になる。
// ⚠️ PREVIEW_ROOT（Kodai）そのものは見せない。隣に 05_Personal・08_Money がある。
//    入口の判定は必ず previewRelOk / previewRealOk を通す（startsWith(PREVIEW_ROOT) だけで済ませない）。
//
// ⚠️ iCloud のフォルダは、同期系の fs 呼び出し（readdirSync など）が
// 数分単位で返ってこないことがある。Node は1本のループで動いているので、
// そこで固まるとターミナル表示もキー送信も全部止まる（実際に止めた）。
// このフォルダを触るときは必ず非同期＋制限時間つきで扱うこと。
const PREVIEW_ROOT = path.join(
  os.homedir(), 'Library', 'Mobile Documents', 'com~apple~CloudDocs', 'Kodai');
const PREVIEW_OUT_NAME = '04_つみきリモート制作物';
const PREVIEW_TOPS = [PREVIEW_OUT_NAME, '00_Tsumiki'];
// 2026-09-27 に、それまで受け取り口の直下にあったプロジェクトを 00_Tsumiki・02_Apple・05_Personal へ仕分けた。
// 古い履歴の `~/つみき出力/<プロジェクト>/…` を引き直すための対応表（プロジェクト名 → Kodai からの新しい場所）。
// ⚠️ お客様の名前が入るので公開リポジトリには置かない（~/.tsumiki-remote/moved.json）
const MOVED_FILE = path.join(os.homedir(), '.tsumiki-remote', 'moved.json');
let movedCache = { at: 0, map: {} };
function movedMap() {
  if (Date.now() - movedCache.at < 60000) return movedCache.map;
  let map = {};
  try { map = JSON.parse(fs.readFileSync(MOVED_FILE, 'utf8')) || {}; } catch (e) { /* 無ければ引き直さない */ }
  movedCache = { at: Date.now(), map };
  return map;
}
// やり取りの中で作ったものはここ。Mac からは `~/つみき出力/` がその近道。
const PREVIEW_OUT = path.join(PREVIEW_ROOT, PREVIEW_OUT_NAME);
fsp.mkdir(PREVIEW_OUT, { recursive: true }).catch(() => {});

// rel（字の上）が見せてよい置き場の中か。先頭が PREVIEW_TOPS のどれかで、`..` を含まない
function previewRelOk(rel) {
  const segs = String(rel || '').split(/[\\/]/);
  return PREVIEW_TOPS.includes(segs[0]) && !segs.includes('..');
}
// realpath を辿った先が見せてよい置き場の中か（rootReal＝PREVIEW_ROOT の realpath）
// allowRoot＝Kodai そのもの（入口の一覧）を許すか。許しても、並べるのは PREVIEW_TOPS だけ
function previewRealOk(real, rootReal, allowRoot) {
  if (real === rootReal) return !!allowRoot;
  return PREVIEW_TOPS.some((t) => {
    const top = path.join(rootReal, t);
    return real === top || real.startsWith(top + path.sep);
  });
}

// 制限時間つきで待つ。返ってこない相手を切り離すための保険。
function within(promise, ms, label) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(label + 'が時間内に返りません')), ms); }),
  ]);
}
const SKIP_DIR = /^(\.git|node_modules|\.next|dist|build|\.venv|__pycache__)$/;
// ⚠️ パッケージ（中身がフォルダだがひとつの書類）は**中に入らない**。深さを広げた結果、
//    `…タブグループ整理.app.backup/Contents/Resources/applet.icns` が「最近」に出てきた
//    （2026-09-12 点検で実測）。記録の「パッケージの中身は触らない」とも食い違う
const PKG_DIR = /\.(app|key|pages|numbers|rtfd|scptd|photoslibrary|fcpbundle|sparsebundle)(\.[^.\/]*)?$/i;
const PREVIEW_EXT = /\.(html?|svg|pdf|png|jpe?g|gif|webp|md|txt|csv|json)$/i;
// 履歴の中で「押せる名前」として光らせる種類。PREVIEW_EXT（画面の中で見られるもの）より広い。
// ⚠️ 2026-09-30：`.shortcut` は印（made.jsonl）で5番目に多い（32件）のに、PREVIEW_EXT だけで
//    照合していたので**一度も光らなかった**。光らせる判定と「中で見られるか」は別の問い。
//    見られない種類はファイルアプリで開く（shortcut なら取り込み画面が出る）。
// ⚠️ 同じ一覧が public/index.html の RE_FILE・RE_SENT_EXT にもある。変えたら
//    `node bin/link_ext_check.js`（3か所の一致と、印に多い種類の漏れを見る）
const LINK_EXT = /\.(html?|svg|pdf|png|jpe?g|gif|webp|md|txt|csv|json|shortcut|mp4|mov|m4a|mp3|heic|pptx|key|numbers|docx|xlsx|zip)$/i;

// ------------------------------------------------------------------ 「最近」
//
// 置き場ぜんぶを新しい順に集める。2026-09-12 に作り直した。
//
// ⚠️ 前は深さ2までしか見ておらず、**1,339件のうち828件（62%）が最初から
//    出てこなかった**（実測）。とくに `11_やりとり出力/Instagram運用` の360件は
//    丸ごと不在で、直近7日に作った506件のうち304件が「最近」に現れなかった。
//    ＝「作ったのに出ない」の正体はここ。深さを広げるかわりに締め切りを持たせる。
//
// ⚠️ 締め切りは walk 自身に持たせる。呼び手の `within` は**待つのをやめるだけ**で
//    探索は裏で回り続け、押し直すたびに1本増えていた（README「まだ直していない」の1件目）。
//    走っている探索が1本あるあいだは、次の人はそれに相乗りする（下の recentRunning）。
//
// ⚠️ 見せられない形式（mp4・pptx・py など）も**隠さない**。フォルダを辿る画面は
//    前から隠していないので、最近だけ隠すと同じ置き場が2つの顔を持つことになる。
//    開けるかどうかは open で返し、画面は薄く出す。
// ⚠️ 実測（2026-09-12 点検）＝フォルダ6段に35件・7段は .app の中身だけ。**余裕は0段**なので、
//    ここで落ちたものは `deep` に数えて画面に「途中まで」と出す（無言で消さない）
const RECENT_DEPTH = 7;
const RECENT_BUDGET_MS = 3500;       // これを過ぎたら打ち切って、集まったぶんを返す
const RECENT_MAX = 20000;
const RECENT_TTL_MS = 45000;         // 集めた結果を手元に置く時間（引っぱって更新で無視）
const RECENT_FANOUT = 8;             // 同時に readdir するフォルダの数

let recentCache = { at: 0, list: null, partial: false };
let recentRunning = null;

// 幅優先で集める。深さ優先にすると、途中で締め切りが来たとき
// 「最初の枝だけ深く、あとは空」という偏った結果になる
async function scanRecent(deadline) {
  const out = [];
  let queue = PREVIEW_TOPS.map((t) => ({ dir: path.join(PREVIEW_ROOT, t), depth: 0 }));
  let partial = false, deep = 0;
  // ⚠️ **1件ずつ締め切りで包む。** ここを裸の await にしていて事故りかけた（2026-09-12 点検）。
  //    TCC（プライバシー保護）で止められた iCloud の呼び出しは**断られるのではなく返ってこない**ので、
  //    1本ハングすると `Promise.all` が解けず、while の頭にある締め切りに一生たどり着かない。
  //    そのまま `recentRunning` が残り続け、**以後すべての「最近」が（引っぱって更新でも）
  //    サーバーを再起動するまで死ぬ**＝直したはずの「出たり出なかったり」より悪い。
  const left = () => Math.max(250, deadline - Date.now());
  while (queue.length) {
    if (Date.now() > deadline || out.length >= RECENT_MAX) { partial = true; break; }
    const batch = queue.splice(0, RECENT_FANOUT);
    const next = [];
    await Promise.all(batch.map(async (job) => {
      let entries;
      try {
        entries = await within(fsp.readdir(job.dir, { withFileTypes: true }), left(), 'iCloud');
      } catch (e) { partial = true; return; }    // 返ってこないフォルダは置いていく
      await Promise.all(entries.map(async (e) => {
        if (e.name.startsWith('.')) return;
        const full = path.join(job.dir, e.name);
        if (e.isDirectory()) {
          if (SKIP_DIR.test(e.name) || PKG_DIR.test(e.name)) return;
          // 深さで落としたものは黙って消さず、partial として画面に出す
          // （前は深さ2で828件が無言で消えていた。同じことを繰り返さない）
          if (job.depth >= RECENT_DEPTH) { deep++; partial = true; return; }
          next.push({ dir: full, depth: job.depth + 1 });
          return;
        }
        try {
          const st = await within(fsp.stat(full), left(), 'iCloud');
          out.push({
            rel: path.relative(PREVIEW_ROOT, full), name: e.name,
            mtime: st.mtimeMs, size: st.size, open: PREVIEW_EXT.test(e.name),
          });
        } catch (e2) { /* 読めないものは飛ばす */ }
      }));
    }));
    queue = queue.concat(next);
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return { list: out, partial, deep };
}

async function recentFiles(fresh) {
  if (!fresh && recentCache.list && Date.now() - recentCache.at < RECENT_TTL_MS) return recentCache;
  // 走っている1本に相乗りする。⚠️ ただし**締め切りを過ぎたものには乗らない**。
  // 乗り続けると、詰まった1本が全員を道連れにして二度と復帰しない
  if (recentRunning && Date.now() < recentRunning.until) return recentRunning.p;
  let mine = null;
  const free = () => { if (recentRunning === mine) recentRunning = null; };
  const p = (async () => {
    try {
      const r = await scanRecent(Date.now() + RECENT_BUDGET_MS);
      recentCache = { at: Date.now(), list: r.list, partial: r.partial, deep: r.deep };
      return recentCache;
    } finally { free(); }
  })();
  mine = { p, until: Date.now() + RECENT_BUDGET_MS + 1500 };
  recentRunning = mine;
  // ⚠️ 解放を finally だけに任せない。それでも返らない相手が出たときの最後の錠前
  const t = setTimeout(free, RECENT_BUDGET_MS + 2000);
  if (t.unref) t.unref();
  return p;
}

// ------------------------------------------------------------------ 「印」
//
// `tsumiki_out.py`（置き場を聞く道具）と `tsumiki_pin.py` が、作ったものに
// 印を付けて `~/.tsumiki-remote/made.jsonl` に1行ずつ書き足していく。
//
// なぜ探索（recentFiles）と別に持つか：
//   ・探索は締め切り（3.5秒）で打ち切られる。**実データではほぼ毎回「途中まで」**
//     になる（2026-09-16 実測）＝拾い漏れがありうる
//   ・探索は時刻しか見ないので、同じ時間に別の席が書き出したものも混ざる
// 印のほうは stat 1回で済むので、この2つを受けない。帯の芯はこちら。
//
// ⚠️ 印は「これから置く場所」に付く（道具がパスを返す時点ではまだ無い）。
//    だから**実際にできたものだけ**を残す＝置くのをやめた分の幽霊を出さない。
const MADE_FILE = path.join(CONF_DIR, 'made.jsonl');

// 印を新しい順に読む（重複なし）。stat はしない＝ここは字を読むだけ。
async function pinnedRows(limit) {
  let text = '';
  try { text = await within(fsp.readFile(MADE_FILE, 'utf8'), 1500, '印の控え'); }
  catch (e) { return []; }                       // まだ1件も無い＝ふつうのこと
  const lines = text.split('\n');
  const seen = new Set();
  const rows = [];
  for (let i = lines.length - 1; i >= 0 && rows.length < limit; i--) {
    const s = lines[i].trim();
    if (!s) continue;
    let o;
    try { o = JSON.parse(s); } catch (e) { continue; }   // 壊れた行は飛ばす
    // ⚠️ `null` や数字だけの行も JSON としては読めてしまう。ここで弾かないと
    //    `o.rel` で投げて、照合ごと全部止まる（2026-09-16 反証役が再現）
    if (!o || typeof o !== 'object') continue;
    const rel = String(o.rel || '');
    // ⚠️ 置き場の外を指す印は見に行かない（道具の側でも弾いているが、ここでも止める）
    if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) continue;
    if (seen.has(rel)) continue;                 // 同じものは新しいほうだけ
    seen.add(rel);
    // seat・born＝置いた席（tmux の席名と、その席ができた時刻＝秒）。画面が「押した席が置いた物」に
    // 決めるため（2026-11-23）。古い印には無い
    const seat = typeof o.seat === 'string' ? o.seat : '';
    const born = Number(o.born) || 0;
    rows.push(seat && born ? { rel, at: Number(o.at) || 0, seat, born } : { rel, at: Number(o.at) || 0 });
  }
  return rows;
}

// 画面に出ている「名前」を、開ける場所の**候補**に変える。
//
// 履歴の中の `使い方.png` を押して開くための照合（2026-09-16）。
// **パスではなく名前で引く**のは、端末が51桁しかなく、長いパスは4行に割れたうえ
// `… +2 lines` で省略され、右から別の字が割り込むため（実測）。名前なら1行に収まる。
//
// ⚠️ **1つに決めない。候補を全部返す。**
//    最初は「同じ名前ならいちばん新しいもの」を返していた。ところが置き場の決まり
//    （ファイル名に版や日付を付けない＝版はフォルダが持つ）と組み合わさると、
//    **同じ名前はふつうに起きる**。実データで数えると、光る名前のうち2本以上あるものが
//    145種類（`img1.png` ×8 は別々のお返事カード8枚ぶん）。8/31 の履歴で押すと
//    9/15 の別物が開く＝この機能でいちばん避けたいことだった（反証役の指摘）。
//    名前だけでは原理的に1つに絞れないので、2本以上なら画面で場所を見せて選ばせる。
//
// 探す先は2つ：
//   ① 「最近」の写し（recentCache）
//   ② 印（made.jsonl）。写しに載っていない・写しが古いものを stat で今の姿にする
const LOOKUP_PINS = 400;
const LOOKUP_MAX = 12;                 // 1つの名前につき返す候補の数
const LOOKUP_MAX_OPEN = 60;            // 押したとき（max を付けて聞く）の上限
// ⚠️ 写しを集め直すのは、**一度も無いとき**か、ここより古いときだけ。
//    前は照合のたびに recentFiles を起こしていて、見つからない名前（README.md など）を
//    画面が60秒ごとに聞き直すたびに、置き場全体の探索（最大3.5秒）が回り続けていた
//    （反証役の指摘）。新しく作ったものは印で拾えるので、写しは遅れてよい
const LOOKUP_STALE_MS = 10 * 60 * 1000;

// ありふれた名前。**印の無いものは光らせない。印があっても、押したら場所を見せて選ばせる。**
// ⚠️ 実データで踏んだ（2026-09-16）：履歴に出ていた `index.html` は
//    このリポジトリのファイルなのに、置き場の別物（PRスライドの中の index.html）が
//    当たって光った。こういう名前は、画面の字が置き場のものを指している保証が無い
const COMMON_NAME = new RegExp('^(?:index|readme|main|app|application|style|styles|script|scripts'
  + '|server|client|config|settings|package|data|test|tests|sample|example|demo|temp|tmp'
  + '|untitled|document|image|images|img|photo|icon|favicon|logo|note|notes|memo|log|output|result'
  + '|screenshot|名称未設定|無題|スクリーンショット|画像|写真|メモ|資料|\\d{4}-\\d{2}-\\d{2}|\\d+)'
  + '(?:[ _.(-].*|\\d+.*)?$', 'i');

function commonName(base) {
  return COMMON_NAME.test(base.replace(/\.[^.]*$/, ''));
}

async function lookupNames(names, max) {
  max = max || LOOKUP_MAX;
  // ⚠️ 待たない。ここで探索の3.5秒を待つと、名前が光るまで画面が止まって見える。
  //    写しがまだ無いことは warming で返し、画面側はその回の「無かった」を覚えない
  const warming = !recentCache.list;
  if (warming || Date.now() - recentCache.at > LOOKUP_STALE_MS) recentFiles(false).catch(() => {});
  const want = new Set(names);
  const cands = new Map();                       // 名前 → Map(rel → {rel, mtime, pin})
  // size＝押したときに「中身が同じ複製か」を見分けるため（受け取りの複製と元の置き場など）
  const add = (base, rel, mtime, pin, size, row) => {
    let m = cands.get(base);
    if (!m) { m = new Map(); cands.set(base, m); }
    let cur = m.get(rel);
    if (!cur) { cur = { rel, mtime, pin, size }; m.set(rel, cur); }
    else {
      // 写しと印で同じものを2度見たら、新しいほうの時刻・大きさと「印あり」を残す
      if (mtime > cur.mtime) { cur.mtime = mtime; cur.size = size; }
      if (pin) cur.pin = true;
    }
    if (row && row.seat) { cur.seat = row.seat; cur.born = row.born; }
  };
  if (recentCache.list) {
    for (const f of recentCache.list) {
      const base = f.rel.split('/').pop();
      if (want.has(base) && LINK_EXT.test(base)) add(base, f.rel, f.mtime, false, f.size);
    }
  }
  const pins = await pinnedRows(LOOKUP_PINS);
  await Promise.all(pins.map(async (r) => {
    const base = r.rel.split('/').pop();
    if (!want.has(base) || !LINK_EXT.test(base) || !previewRelOk(r.rel)) return;
    try {
      const st = await within(fsp.stat(path.join(PREVIEW_ROOT, r.rel)), 1200, 'iCloud');
      if (st.isFile()) add(base, r.rel, st.mtimeMs, true, st.size, r);
    } catch (e) { /* もう無い・読めないものは候補にしない */ }
  }));
  const found = {};
  for (const [base, m] of cands) {
    const all = Array.from(m.values());
    const common = commonName(base);
    // ありふれた名前は、印のあるものが1つも無ければ光らせない
    if (common && !all.some((c) => c.pin)) continue;
    all.sort((a, b) => b.mtime - a.mtime);       // 新しい順（並べ替えは全部そろってから）
    found[base] = { list: all.slice(0, max), total: all.length, common };
  }
  return { found, warming };
}

// 「送ったファイル」の枠から繋ぎ直した**パスそのもの**を、置き場の中の場所に変える。
//
// ファイルを送ると、端末には必ず次の形の枠が出る（2026-09-16 実測）：
//
//     ›      ~/つみき出力/Instagram運用/つみきス (214.3
//     [image]トーリー_募集/V2/画像/つみきストー KB)
//            リー_募集3_料金の目安_特典入り_2026
//            -09-15.png
//
// 左の `›` `[image]` と右の大きさを外せばパスが丸ごと戻る（画面側で繋ぐ）。
// 名前で引く lookupNames と違って**1つに決まる**ので、同じ名前の取り違えが起きない。
// ⚠️ 置き場（PREVIEW_ROOT）の外は、字が合っていても返さない。
const RESOLVE_MAX = 20;

function sentPathRel(p) {
  let abs = String(p || '').trim();
  if (abs.startsWith('~/')) abs = path.join(os.homedir(), abs.slice(2));
  if (!path.isAbsolute(abs)) return null;
  abs = path.normalize(abs);
  // `~/つみき出力` は `04_つみきリモート制作物` への近道（シンボリックリンク）。
  // realpath は iCloud を触るので使わず、字の上で置き換える
  const alias = path.join(os.homedir(), 'つみき出力') + path.sep;
  if (abs.startsWith(alias)) abs = path.join(PREVIEW_OUT, abs.slice(alias.length));
  // 2026-09-27 より前の履歴に残るフルパス（00_Tsumiki/11_やりとり出力/…）も、移した先で引く
  const oldOut = path.join(PREVIEW_ROOT, '00_Tsumiki', '11_やりとり出力') + path.sep;
  if (abs.startsWith(oldOut)) abs = path.join(PREVIEW_OUT, abs.slice(oldOut.length));
  if (!abs.startsWith(PREVIEW_ROOT + path.sep)) return null;
  const rel = abs.slice(PREVIEW_ROOT.length + 1);
  if (!rel || !previewRelOk(rel) || !LINK_EXT.test(rel)) return null;
  return rel;
}

async function resolvePaths(paths) {
  const found = {};
  let stale = false;
  await Promise.all(paths.map(async (p) => {
    const rel0 = sentPathRel(p);
    if (!rel0) return;
    // それより前の履歴の `~/つみき出力/<プロジェクト>/…` は、無ければ移した先（movedMap）で引き直す。
    // 移した先も見せてよい置き場の中（previewRelOk）でなければ引かない（02_Apple・05_Personal は見せない）
    const tries = [rel0];
    const out = PREVIEW_OUT_NAME + '/';
    if (rel0.startsWith(out)) {
      const rest = rel0.slice(out.length);
      const i = rest.indexOf('/');
      const to = i > 0 && movedMap()[rest.slice(0, i)];
      if (to && previewRelOk(to)) tries.push(to + rest.slice(i));
    }
    try {
      for (const rel of tries) {
        try {
          const st = await within(fsp.stat(path.join(PREVIEW_ROOT, rel)), 1200, 'iCloud');
          if (st.isFile()) { found[p] = { rel, mtime: st.mtimeMs }; return; }
        } catch (e) {
          if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) continue;
          throw e;
        }
      }
    } catch (e) {
      // ⚠️ 時間切れは「無い」ではない。stale を返して、画面が「無かった」を覚えないようにする
      //    （覚えると、iCloud が遅かっただけのファイルが60秒光らない＝反証役の指摘）
      if (!e || (e.code !== 'ENOENT' && e.code !== 'ENOTDIR')) stale = true;
    }
  }));
  return { found, stale };
}

// 一度に書き出したかたまりは1行にまとめる。
// ⚠️ 2026-09-12 実測：120件のうち**57件が9/6の色違いアイコン1回ぶん**で埋まり、
//    遡れるのが6日ぶんしかなかった。まとめないかぎり枠は何度でも食いつぶされる。
const CLUMP_MIN = 3;                       // これ以上並んだらまとめる
// ⚠️ 窓は「10分以内」ではなく**同じ日**にする（2026-09-12 点検）。10分だと、25分おきに
//    書き出したフォルダが別々のかたまりになり、9/6 だけで53行＝150行の35%を食っていた。
//    実測でも「リール動画」が7行に割れていた。日付の見出しがあるので、
//    「その日にそのフォルダから出たもの」で1行にするほうが読む側の頭にも合う

function relParent(rel) { const i = rel.lastIndexOf('/'); return i < 0 ? '' : rel.slice(0, i); }
function relBase(rel) { return rel.split('/').pop(); }

// ⚠️ 「並びの上で連続しているもの」だけを束ねると、ほとんど束ならない。
//    同じ13:11に作った お返事カードの4点（card.json / img1.png / card.html / card.png）の
//    あいだに、別フォルダの文面が1件挟まるだけで切れてしまう（2026-09-12 実測）。
//    そこで**フォルダごとに「開いているかたまり」を持ち**、時刻が10分以上あいたら閉じる。
// その日かどうかは Mac の時計で決める（画面の日付見出しと同じ切り方）
function dayKey(ms) {
  const d = new Date(ms);
  return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
}

function fileRow(f) {
  return { name: f.name, rel: f.rel, dir: false, mtime: f.mtime, size: f.size, open: f.open };
}

// ⚠️ かたまりに**ならなかった**ものは、元の位置のまま出す。先に組んでから展開すると
//    「15:35 → 15:34 → 15:35」と時刻が前後して、新しい順という約束が崩れた（実測）。
//    だから2周する＝1周目でかたまりを決め、2周目で新しい順に並べながら差し替える。
function clumpRecent(list, limit) {
  const open = new Map();     // フォルダ → いま開いているかたまり
  const owner = new WeakMap();  // ファイル → 属するかたまり（写しを汚さない）
  for (const f of list) {
    const par = relParent(f.rel);
    // 置き場の直下にじかに置かれたものは、まとめる先のフォルダが無いので束ねない
    if (!par) continue;
    const g = open.get(par);
    if (g && g.day === dayKey(f.mtime)) {
      g.items++; owner.set(f, g); g.kids.push(fileRow(f));
      if (!g.shot && THUMBABLE_RE.test(f.name)) g.shot = f;
      continue;
    }
    const ng = { par, items: 1, mtime: f.mtime, day: dayKey(f.mtime), kids: [fileRow(f)] };
    if (THUMBABLE_RE.test(f.name)) ng.shot = f;
    open.set(par, ng);
    owner.set(f, ng);
  }
  const rows = [];
  const done = new Set();
  for (const f of list) {
    if (rows.length >= limit) break;
    const g = owner.get(f);
    if (!g || g.items < CLUMP_MIN) { rows.push(fileRow(f)); continue; }
    if (done.has(g)) continue;                  // かたまりの2件目から先は出さない
    done.add(g);
    const row = { name: relBase(g.par), rel: g.par, dir: true, clump: g.items, mtime: g.mtime };
    // 中の絵を1枚だけ代表に出す。フォルダの印だけだと、35枚のスクショも
    // 3つの下ごしらえも同じ青い四角になって、見分けがつかない
    if (g.shot) { row.shot = g.shot.rel; row.shotAt = g.shot.mtime; }
    // 押したら**このかたまりの中身だけ**を出す（2026-09-13）。フォルダに入るだけだと、
    // 「Instagram運用／まとめて4件」を押しても37件の一覧（フォルダ17個が先）の
    // 30行目あたりに4枚が埋もれ、「写真が開けない」に見えた
    row.kids = g.kids;
    rows.push(row);
  }
  return rows;
}

// iCloud が読めないとき、「許可が切れた」のか「ただ遅い」のかを見分ける。
//
// 見分けの根拠：TCC（プライバシー保護）で止められた呼び出しは、**断られるのではなく
// 返ってこない**。2026-09-04 に実際に起きた＝brew が node を上げた（アドホック署名なので
// 実体が変わると許可が無効になる）ら、この画面が「読み込めませんでした」としか
// 言わなくなり、原因にたどり着くまで30分かかった。同じことが node を上げるたびに起きる。
//
//   ・守られていない場所（このアプリ自身の置き場）が読めない → Mac ごとおかしい
//   ・フォルダの一覧（中身ではなく名前だけ）が返らない → 遅いのではなく止められている
//     （名前の一覧は手元にある情報なので、電波が遅くても待たされることはない）
const MOBILE_DOCS = path.join(os.homedir(), 'Library', 'Mobile Documents');
let diagCache = { at: 0, why: '' };

async function diagnosePreviewRoot() {
  if (Date.now() - diagCache.at < 30000) return diagCache.why;   // 連打で何度も調べない
  let why = 'slow';
  try {
    await within(fsp.readdir(PUBLIC_DIR), 1500, 'アプリの置き場');
    try {
      await within(fsp.readdir(MOBILE_DOCS), 1500, 'iCloud の名前一覧');
    } catch (e) {
      why = 'permission';
    }
  } catch (e) { /* Mac ごと重い。slow のまま */ }
  diagCache = { at: Date.now(), why };
  return why;
}

// 画面にそのまま出す文。ここで何をすればいいかまで書く＝出先でも、これを読めば自分で戻せる
function previewTrouble(why) {
  if (why !== 'permission') {
    return 'iCloud の読み込みが時間内に返りません。\nMac が重いか、iCloud が止まっています。';
  }
  return 'Mac 側の許可が切れています。\n\n'
    + '「システム設定 → プライバシーとセキュリティ → フルディスクアクセス」に\n'
    + 'この node を入れて、スイッチをオンにしてください：\n'
    + process.execPath + '\n\n'
    + '（brew で node を上げるたびに外れます）';
}

// 置き場の中かどうかを確かめてから、本当の場所を返す。外に出るものは null。
// ⚠️ 必ず制限時間つきで呼ぶこと（iCloud の realpath は返らないことがある）
async function resolveInRoot(rel) {
  const full = path.resolve(PREVIEW_ROOT, rel || '.');
  let real, rootReal;
  try {
    rootReal = await within(fsp.realpath(PREVIEW_ROOT), 4000, 'iCloud');
    real = await within(fsp.realpath(full), 4000, 'iCloud');
  } catch (e) { return null; }
  // シンボリックリンクを辿った先が外なら拒否する（/preview/ と同じ守り）
  // Kodai そのもの（rel が空）は入口として許す。並べるのは browseDir が PREVIEW_TOPS に絞る
  if (!previewRealOk(real, rootReal, !rel)) return null;
  return real;
}

// フォルダ1つぶんの中身。フォルダが先、そのあと名前順。
// ⚠️ 見せられない形式（pptx・key・zip など）も**隠さない**。開けないことより
//    「あることが分からない」ほうが困る。開けるかどうかは open で返す。
async function browseDir(rel) {
  const real = await resolveInRoot(rel);
  if (!real) return null;
  const entries = await within(
    fsp.readdir(real, { withFileTypes: true }), 6000, 'iCloud の読み込み');
  const dirs = [], files = [];
  await Promise.all(entries.map(async (e) => {
    if (e.name.startsWith('.')) return;
    // 入口（Kodai そのもの）では、見せてよい2つ以外を並べない
    if (!rel && !PREVIEW_TOPS.includes(e.name)) return;
    const full = path.join(real, e.name);
    const item = { name: e.name, rel: rel ? rel + '/' + e.name : e.name, dir: e.isDirectory() };
    if (e.isDirectory()) {
      if (SKIP_DIR.test(e.name)) return;
      // 中の数は「あると助かる」程度のもの。返ってこなければ黙って諦める
      try {
        const kids = await within(fsp.readdir(full), 2500, 'iCloud');
        item.count = kids.filter((n) => !n.startsWith('.')).length;
      } catch (e2) { /* 数は出さない */ }
      dirs.push(item);
    } else {
      try {
        const st = await within(fsp.stat(full), 2500, 'iCloud');
        item.mtime = st.mtimeMs; item.size = st.size;
      } catch (e2) { /* 日付と大きさは出さない */ }
      item.open = PREVIEW_EXT.test(e.name);
      files.push(item);
    }
  }));
  const byName = (a, b) => a.name.localeCompare(b.name, 'ja');
  // 入口では制作物を先に（PREVIEW_TOPS の順）
  if (!rel) dirs.sort((a, b) => PREVIEW_TOPS.indexOf(a.name) - PREVIEW_TOPS.indexOf(b.name));
  else dirs.sort(byName);
  files.sort(byName);
  return { dir: rel, entries: dirs.concat(files) };
}

// 名前でさがす。置き場ぜんぶを深さ4まで。フォルダが先、ファイルは新しい順。
async function searchFiles(q, limit = 200) {
  const needle = q.toLowerCase();
  const dirs = [], files = [];
  async function walk(dir, depth) {
    if (depth > 4 || dirs.length + files.length >= limit) return;
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { return; }
    for (const e of entries) {
      if (e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      const rel = path.relative(PREVIEW_ROOT, full);
      const hit = e.name.toLowerCase().includes(needle);
      if (e.isDirectory()) {
        if (SKIP_DIR.test(e.name)) continue;
        if (hit) dirs.push({ name: e.name, rel, dir: true });
        await walk(full, depth + 1);
      } else if (hit) {
        let st = null;
        try { st = await fsp.stat(full); } catch (e2) { /* 読めないものは日付なしで出す */ }
        files.push({
          name: e.name, rel, dir: false,
          mtime: st ? st.mtimeMs : 0, size: st ? st.size : 0,
          open: PREVIEW_EXT.test(e.name),
        });
      }
    }
  }
  for (const t of PREVIEW_TOPS) await walk(path.join(PREVIEW_ROOT, t), 0);
  dirs.sort((a, b) => a.name.localeCompare(b.name, 'ja'));
  files.sort((a, b) => b.mtime - a.mtime);
  return dirs.concat(files).slice(0, limit);
}

const PREVIEW_MIME = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf',
  '.md': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
};

// ---------------------------------------------------------------- カメラ（2026-11-16）
// Mac の内蔵カメラで1枚撮る。node（launchd）はカメラの許可を持てず、ffmpeg を直に撃つと
// 許可を待ったまま止まる（実測）。node に許可を渡すと node のプログラム全部（Claude Code も）に
// カメラが渡るので、許可は専用の小さなアプリ ~/Applications/つみきカメラ.app だけに持たせ、
// `open` で起こす（作り方は camera/build.sh）。幕（つみきロック）が掛かっていても撮れる。
// 撮った1枚は iCloud の受け取り口 `つみきカメラ/` にも置く（iPhone のファイル App から見られる）。
// ⚠️ 撮っている間は緑のランプが点く（機械の側なので消せない）。
// ⚠️ iCloud への書き込みは cp を制限時間つきで（同期で触ると固まる＝PREVIEW_ROOT の注）。
const CAMERA_APP = path.join(os.homedir(), 'Applications', 'つみきカメラ.app');
const CAMERA_TMP = path.join(os.homedir(), '.tsumiki-remote', 'cam');
const CAMERA_DIR_NAME = 'つみきカメラ';
let cameraBusy = null;
let cameraWaiting = 0;
// 撮れる形（つみきカメラの formats のうち4つ）。画面から名前で選ぶ。既定は縦長（2026-11-16 本人「基本的に9:16で」）
const CAMERA_SHAPES = { '9:16': '1080x1920', '16:9': '1920x1080', '4:3': '1760x1328', '1:1': '1552x1552' };
const CAMERA_DEFAULT = '9:16';
// 待つのは20秒。つみきカメラ側の時間切れ（許可済みなら15秒）より長くしておき、それでも返らなければ止める
// ＝アプリが残ってランプが点きっぱなし・次の撮影とカメラを取り合う、を防ぐ（反証役 2026-11-16）
const CAMERA_WAIT_MS = 20000;
function cameraName(d) {
  const z = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}月${d.getDate()}日 ${z(d.getHours())}時${z(d.getMinutes())}分${z(d.getSeconds())}秒.jpg`;
}
// 一時置き場を空にする。撮影は1枚ずつなので、撮る前に消してよい（遅れて書かれた部屋の写真を残さない）
async function cameraSweep() {
  let names = [];
  try { names = await fsp.readdir(CAMERA_TMP); } catch (e) { return; }
  await Promise.all(names.map((n) => fsp.unlink(path.join(CAMERA_TMP, n)).catch(() => {})));
}
cameraSweep();
function cameraShoot(shape) {
  if (shape != null && !Object.prototype.hasOwnProperty.call(CAMERA_SHAPES, shape)) {
    return Promise.reject(Object.assign(new Error('その形では撮れません'), { code: 400 }));
  }
  const fmt = CAMERA_SHAPES[shape == null ? CAMERA_DEFAULT : shape];
  // 待ちは1件まで。それ以上の連打は断る（諦めた要求の分まで撮ってランプを点け続けない）
  if (cameraBusy && cameraWaiting >= 1) {
    return Promise.reject(Object.assign(new Error('撮っています。少し待ってください'), { code: 429 }));
  }
  return (async () => {
    cameraWaiting++;
    try { while (cameraBusy) await cameraBusy.catch(() => {}); } finally { cameraWaiting--; }
    cameraBusy = cameraRun(fmt).finally(() => { cameraBusy = null; });
    return cameraBusy;
  })();
}
async function cameraRun(fmt) {
  await fsp.mkdir(CAMERA_TMP, { recursive: true, mode: 0o700 });
  await cameraSweep();
  const tmp = path.join(CAMERA_TMP, `shot-${process.pid}-${Date.now()}.jpg`);
  const res = await new Promise((resolve) => {
    execFile('/usr/bin/open', ['-W', '-g', '-n', '-a', CAMERA_APP, '--args', tmp, fmt], { timeout: CAMERA_WAIT_MS },
      (err) => resolve(err ? (err.killed ? 'timeout' : 'fail') : 'ok'));
  });
  if (res === 'timeout') {
    // open だけ殺しても、つみきカメラは生きている。止める（撮影は1枚ずつなので、残っているのはこの1つ）
    // 止め終わるまで待つ（待たずに次の撮影が始まると、遅れた pkill が新しい方を止めかねない）
    await new Promise((r) => execFile('/usr/bin/pkill', ['-f', CAMERA_APP + '/Contents/MacOS/'], { timeout: 4000 }, () => r()));
  }
  let img = null, why = '', dark = false;
  try { img = await fsp.readFile(tmp); } catch (e) {
    try { why = (await fsp.readFile(tmp + '.err', 'utf8')).trim(); } catch (e2) { /* 理由なし */ }
  }
  try { await fsp.access(tmp + '.dark'); dark = true; } catch (e) { /* 明るい */ }
  if (!img || !img.length) {
    cameraSweep();
    const e = new Error(why
      || (res === 'timeout' ? '20秒待っても撮れませんでした（ほかのアプリがカメラを使用中かもしれません）'
        : res === 'fail' ? 'つみきカメラを起こせません' : '撮れませんでした'));
    e.code = 503;   // 機械の都合で撮れない（サーバーの故障の 500 と分ける）
    throw e;
  }
  const name = cameraName(new Date());
  const dir = path.join(PREVIEW_OUT, CAMERA_DIR_NAME);
  // 書きかけを iCloud に同期させない：隠し名（.〜.part）に写してから名前を付け替える
  const part = path.join(dir, '.' + name + '.part');
  const saved = await new Promise((resolve) => {
    execFile('/bin/mkdir', ['-p', dir], { timeout: 8000 }, (e1) => {
      if (e1) return resolve(false);
      execFile('/bin/cp', [tmp, part], { timeout: 10000 }, (e2) => {
        if (e2) { execFile('/bin/rm', ['-f', part], { timeout: 8000 }, () => {}); return resolve(false); }
        execFile('/bin/mv', ['-f', part, path.join(dir, name)], { timeout: 8000 }, (e3) => resolve(!e3));
      });
    });
  });
  cameraSweep();
  console.log(`camera ${img.length}B saved=${saved}${dark ? ' dark' : ''}`);
  return { img, name, saved, dark };
}

// ---------------------------------------------------------------- HTTP

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, {
    'content-type': type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  res.end(body);
}

// 席の中の Claude Code を強制停止する（2026-10-31）。
// Claude Code は `/exit` でも kill-session でも、終わるときの後始末で Remote Control の
// チャットをアーカイブする＝Claude の一覧から消える。SIGKILL なら後始末が走らず、
// オフラインのチャットとして一覧に残る（使い捨ての席で3通りを比べて実測。12分半後も残った）。
// 「隠すだけ」には戻さない（下の /api/kill の注）。席は今までどおり本当に閉じる。
// ⚠️ 撃つのは「この席のペインの中で動いている claude」だけ。見つからなければ何もしない。
//    SIGKILL は子を道連れにしないので、控えておいた子孫には SIGHUP を送る。
//    kill-session が席に送るのと同じ合図＝nohup の常駐は今までどおり残る（SIGTERM だと止めてしまう）。
// ⚠️ 失敗しても席は閉じる（チャットがアーカイブされるだけで、消えはしない）。
//    claude らしい席なのに止められなかったときは warn を返して画面に知らせる。
//    アーカイブされたかまでは見ていないので、画面は「可能性」と言う。
const CLAUDE_CMD_RE = /^(?:\S*\/)?claude(?:\.exe)?(?:\s|$)|^(?:\S*\/)?node\s+\S*claude-code\S*\/cli\.js(?:\s|$)/;   // 先頭の語だけ見る（`vim /tmp/claude` に当てない）
const CLAUDE_PANE_RE = /^claude(?:\.exe)?$|^\d+\.\d+\.\d+$/;   // tmux の pane_current_command（版番号で出ることがある）
function psTable() {
  return new Promise((resolve) => {
    execFile('/bin/ps', ['-axo', 'pid=,ppid=,command='], { timeout: 3000, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => {
      if (err) return resolve([]);
      resolve(String(stdout).split('\n').map((l) => l.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/)).filter(Boolean)
        .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3] })));
    });
  });
}
function claudePidsIn(table, panePids) {
  const seen = new Set(panePids);
  const stack = panePids.slice();
  const found = [];
  while (stack.length) {
    const cur = stack.pop();
    for (const r of table) {
      if (r.pid === process.pid || seen.has(r.pid)) continue;
      if (r.ppid === cur) { seen.add(r.pid); stack.push(r.pid); }
    }
  }
  for (const r of table) if (seen.has(r.pid) && CLAUDE_CMD_RE.test(r.cmd)) found.push(r.pid);
  return found;
}
function descendantsOf(table, root) {
  const out = [];
  const stack = [root];
  while (stack.length) {
    const cur = stack.pop();
    for (const r of table) if (r.ppid === cur && r.pid !== process.pid) { out.push(r.pid); stack.push(r.pid); }
  }
  return out;
}
// 席のコマンドが claude そのものだと、強制停止した時点で席も消えている。
// そのときの「席が見つからない」は閉じられた扱いにする
async function closeSeatAfterStop(name, hard) {
  const r = await tmux(['kill-session', '-t', '=' + name + ':']);
  if (!r.ok && hard.n && /can't find session/.test(r.err || '')) return { ok: true };
  return r;
}

async function stopClaudeHard(name) {
  let looksClaude = false;
  try {
    const r = await tmux(['list-panes', '-s', '-t', '=' + name + ':', '-F', '#{pane_pid} #{pane_current_command}']);
    if (!r.ok) { console.log(`kill ${name}: 席が読めず強制停止せず`); return { n: 0, warn: false }; }
    const panes = String(r.out || '').split('\n').map((l) => l.match(/^(\d+) (.*)$/)).filter(Boolean);
    const panePids = panes.map((m) => Number(m[1])).filter((n) => n > 1);
    looksClaude = panes.some((m) => CLAUDE_PANE_RE.test(m[2]));
    const table = await psTable();
    const pids = claudePidsIn(table, panePids);
    const kids = [];
    pids.forEach((pid) => descendantsOf(table, pid).forEach((k) => kids.push(k)));
    let n = 0;
    const killedPids = [];
    for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); n++; killedPids.push(pid); } catch (e) {} }
    for (const k of kids) { if (pids.indexOf(k) < 0) { try { process.kill(k, 'SIGHUP'); } catch (e) {} } }
    if (n) console.log(`kill ${name}: claude を強制停止 ${pids.join(',')}（チャットを残す）`);
    else console.log(`kill ${name}: 強制停止した claude なし${looksClaude ? '（⚠️ claude の席に見える）' : ''}`);
    // SIGKILL は Claude Code の後始末を飛ばすので、pid ごとの空のソケットだけ代わりに片付ける
    for (const pid of killedPids) { try { fs.unlinkSync('/tmp/cc-socks/' + pid + '.sock'); } catch (e) {} }
    return { n, warn: n < pids.length || (!n && looksClaude) };
  } catch (e) {
    console.log(`kill ${name}: 強制停止で失敗 ${e && e.message}`);
    return { n: 0, warn: looksClaude };
  }
}

// ------------------------------------------------ 自分が出した指示を見返す
//
// 返事を読んでいて「何を頼んだんだっけ」となったときに、Claude に聞き直さずに
// 自分の発言だけを並べて見せる（2026-09-30 本人の依頼）。聞き直すと1手使ううえ、
// 作業中の席に割り込むことになるので、会話の記録（jsonl）をこちらで読むだけにする。
//   席 → Claude Code が書く ~/.claude/sessions/<pid>.json の "tmux":"work2:@12.%12"
//        で結びつける（同じ席に古い pid が残ることがあるので、生きているものの最新）
//   → ~/.claude/projects/*/<sessionId>.jsonl
// ⚠️ 記録は数十MBになるので末尾だけ読む。そこに無いほど前の指示は出さない
const CC_DIR = path.join(os.homedir(), '.claude');
const ASKED_TAIL = 4 * 1024 * 1024;
const ASKED_MAX = 8;
function transcriptOf(name) {
  let best = null;
  let files = [];
  try { files = fs.readdirSync(path.join(CC_DIR, 'sessions')).filter((f) => /^\d+\.json$/.test(f)); } catch (e) { return null; }
  for (const f of files) {
    let o;
    try { o = JSON.parse(fs.readFileSync(path.join(CC_DIR, 'sessions', f), 'utf8')); } catch (e) { continue; }
    if (!o || typeof o.tmux !== 'string' || o.tmux.split(':')[0] !== name) continue;
    try { process.kill(o.pid, 0); } catch (e) { continue; }   // 終わった pid の残り
    if (!best || (o.updatedAt || 0) > (best.updatedAt || 0)) best = o;
  }
  if (!best || !/^[0-9a-f-]{36}$/.test(String(best.sessionId))) return null;
  let dirs = [];
  try { dirs = fs.readdirSync(path.join(CC_DIR, 'projects')); } catch (e) { return null; }
  for (const d of dirs) {
    const f = path.join(CC_DIR, 'projects', d, best.sessionId + '.jsonl');
    if (fs.existsSync(f)) return f;
  }
  return null;
}
function askedText(o) {
  if (!o || o.type !== 'user' || o.isMeta || o.isSidechain || !o.message) return '';
  const c = o.message.content;
  let t = typeof c === 'string' ? c
    : Array.isArray(c) && c.every((x) => x && x.type === 'text') ? c.map((x) => x.text).join('\n') : '';
  t = t.trim();
  if (!t) return '';
  // 打ったコマンドは本体だけ（/compact など）
  const cmd = t.match(/<command-name>([^<]*)<\/command-name>/);
  if (cmd) {
    const a = t.match(/<command-args>([^<]*)<\/command-args>/);
    return (cmd[1] + (a && a[1].trim() ? ' ' + a[1].trim() : '')).trim();
  }
  // 人が打っていないもの（裏の作業の知らせ・コマンドの出力など）は出さない
  if (/^<[a-z-]+[\s>]/.test(t)) return '';
  // 送った画像は置き場のパスで入っている。長くて読めないので札にする
  return t.replace(/\S*\/\.tsumiki-remote\/uploads\/\S+/g, '［添付］');
}
function readAsked(file) {
  const size = fs.statSync(file).size;
  const start = Math.max(0, size - ASKED_TAIL);
  const fd = fs.openSync(file, 'r');
  const buf = Buffer.alloc(size - start);
  try { fs.readSync(fd, buf, 0, buf.length, start); } finally { fs.closeSync(fd); }
  const lines = buf.toString('utf8').split('\n');
  if (start > 0) lines.shift();   // 途中から読んだ1行目は切れている
  // 番号だけの返事（「1」「2,3」）が続くと、8件が全部数字で埋まって肝心の頼みごとが
  // 見えなくなる（work2 で実際にそうなっていた）。文章の指示が1件入るまでは読み進める
  const out = [];
  const worded = () => out.some((x) => x.t.length > 8);
  for (let i = lines.length - 1; i >= 0 && (out.length < ASKED_MAX || (!worded() && out.length < 30)); i--) {
    if (!lines[i]) continue;
    let o;
    try { o = JSON.parse(lines[i]); } catch (e) { continue; }
    const t = askedText(o);
    if (t) out.push({ t: t.slice(0, 2000), at: Date.parse(o.timestamp) || 0 });
  }
  return out;
}

function json(res, code, obj) {
  send(res, code, JSON.stringify(obj));
}

// /api/state・/api/pane 用：Accept-Encoding に gzip があり、1KB以上のときだけ gzip（それ以外は今までどおり）。
// 差分を返す方式にはしない（改善点 B1）。非同期の gzip＝巡回の最中に他のリクエストを止めない
const JSON_GZIP_MIN = 1024;
function jsonZ(req, res, code, obj) {
  const raw = Buffer.from(JSON.stringify(obj));
  if (raw.length < JSON_GZIP_MIN || !/\bgzip\b(?!\s*;\s*q=0(?:\.0+)?\b)/.test(String(req.headers['accept-encoding'] || ''))) {
    return send(res, code, raw);
  }
  zlib.gzip(raw, { level: 6 }, (err, z) => {
    if (err) return send(res, code, raw);
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'content-encoding': 'gzip',
      vary: 'accept-encoding',
    });
    res.end(z);
  });
}

function cookieToken(req) {
  const raw = req.headers.cookie || '';
  const m = /(?:^|;\s*)tsumiki_t=([^;]+)/.exec(raw);
  if (!m) return null;
  // ⚠️ 壊れた値（`%` だけ 等）で decodeURIComponent は例外を投げる。ここは
  // 認証の手前＝この関数が投げるとサーバがプロセスごと落ちる（2026-09-01 実証）
  try { return decodeURIComponent(m[1]); } catch (e) { return m[1]; }
}

function authed(req, url) {
  let t;
  try { t = url.searchParams.get('t') || req.headers['x-token'] || cookieToken(req); }
  catch (e) { return false; }
  if (typeof t !== 'string' || !t) return false;
  // ⚠️ 長さは「文字数」ではなく「バイト数」で見る。timingSafeEqual はバイト長が
  // 違うと例外を投げるので、48文字ぶんの日本語を ?t= に付けられるだけで
  // サーバが落ちていた（2026-09-01 実証：合言葉を知らなくても落とせた）
  const a = Buffer.from(t, 'utf8');
  const b = Buffer.from(TOKEN, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// 本文を読み取る。上限を超えたときは **返事を書けるように** 中断する。
// ⚠️ 以前はここで req.destroy() していた（2026-09-02 点検で判明）。返事を書く前に
// ソケットを壊すので、画面側には 413 ではなくネットワーク失敗として届き
// 「MacBook に届きません」＝電波のせいに見える。長文を貼って送ると原因不明のまま
// 本文が消えるので、いちばん当たりにくい壊れ方だった。
// いまは読むのをやめて `tooLarge` の印を付けて返し、呼び出し側が理由を返す。
function readBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let n = 0;
    let chunks = [];
    req.on('data', (c) => {
      n += c.length;
      if (n > limit) {
        const err = new Error('too large');
        err.tooLarge = true;
        err.limit = limit;
        chunks = [];          // もう使わない分は抱えない
        req.pause();
        reject(err);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

// ------------------------------------------------ 画面ファイルの配りかた
//
// ⚠️ ここだけ send() を通さない（2026-09-02）。send() は全部の返事に no-store
// （＝毎回取り直せ）を付けるが、それは **/api/ のためのもの**。席の状態を古い写しで
// 見せると嘘になるので /api/ は no-store のままにする。いっぽう画面のファイルまで
// no-store だと、起動のたびに index.html（実測 161,976B）を丸ごと取りに行っていた。
//
//   ・no-cache ＋ ETag にする＝「毎回聞きには行くが、変わっていなければ本文は送らない」
//     2回目からは 304 で本文 0B（実測）。版の仕組み（BOOT混じり）はそのまま効く
//   ・変わっていたときは gzip で送る＝161,976B → 52,711B（実測 3.07倍）
//
// ETag は mtime とサイズから作る弱いもので足りる。版（currentVersion）は中身の SHA1
// だが、**その計算をやり直す合図も mtime とサイズ**（verCache.key）なので、
// 「版は変わったのに ETag は変わらない」＝読み直しが終わらない、にはならない。
// 材料が同じなので、ふたつは必ず一緒に変わる。
// gzip は同じ版のあいだ使い回す（毎回かけると 4.5ms/回）。
const GZIP_TYPE = /^(text\/|application\/(javascript|json|manifest\+json)|image\/svg)/;
const GZIP_MIN = 1024;
const gzCache = new Map();   // ファイル -> { key, buf }

function gzipFor(file, buf, key) {
  const hit = gzCache.get(file);
  if (hit && hit.key === key) return hit.buf;
  const out = zlib.gzipSync(buf, { level: 6 });
  gzCache.set(file, { key, buf: out });
  return out;
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep) && file !== path.join(PUBLIC_DIR, 'index.html')) {
    return send(res, 403, 'forbidden', 'text/plain; charset=utf-8');
  }
  fs.stat(file, (e1, st) => {
    if (e1 || !st.isFile()) return send(res, 404, 'not found', 'text/plain; charset=utf-8');
    const key = st.mtimeMs + '-' + st.size;
    const etag = 'W/"' + key + '"';
    const type = MIME[path.extname(file)] || 'application/octet-stream';
    const head = {
      'content-type': type,
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      etag,
      'last-modified': new Date(st.mtimeMs).toUTCString(),
      vary: 'accept-encoding',
    };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, head);
      return res.end();
    }
    fs.readFile(file, (e2, buf) => {
      if (e2) return send(res, 404, 'not found', 'text/plain; charset=utf-8');
      let body = buf;
      if (/\bgzip\b/.test(String(req.headers['accept-encoding'] || ''))
          && GZIP_TYPE.test(type) && buf.length >= GZIP_MIN) {
        body = gzipFor(file, buf, key);
        head['content-encoding'] = 'gzip';
      }
      res.writeHead(200, head);
      res.end(req.method === 'HEAD' ? undefined : body);
    });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;

  // manifest は動的に返す。iOS はホーム画面から起動するとき manifest の start_url を使うので、
  // ここにトークンを入れておかないと「ホーム画面に追加」した途端に合言葉を聞かれる
  // （ホーム画面アプリと Safari は localStorage が別領域のため、保存済みの値も引き継がれない）。
  if (p === '/manifest.json') {
    if (!authed(req, url)) return json(res, 401, { error: 'unauthorized' });
    const manifest = {
      name: 'つみきリモート',
      short_name: 'つみきリモート',
      description: 'Mac の tmux セッションをスマホから見て指示する',
      start_url: './?t=' + TOKEN,
      scope: './',
      display: 'standalone',
      // 向きは固定しない。portrait にすると、ホーム画面から起動した iPad が
      // 横向きでも縦のまま表示され、画面の左右が黒く余る（2026-08-31）。
      // 画面は幅で組み替わる（600/900）ので、どちらの向きでも成立する。
      orientation: 'any',
      background_color: '#0e0f12',
      theme_color: '#0e0f12',
      icons: [
        { src: 'icon-180.png', sizes: '180x180', type: 'image/png' },
        { src: 'icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
      ],
    };
    return send(res, 200, JSON.stringify(manifest), 'application/manifest+json; charset=utf-8');
  }

  // 制作物のプレビュー。最初の1回でクッキーを配り、
  // 以降の CSS・画像・フォントの読み込みはクッキーで通す。
  if (p.startsWith('/preview/')) {
    if (!authed(req, url)) return send(res, 401, '合言葉がありません', 'text/plain; charset=utf-8');

    // 合言葉を渡すためだけの挨拶（2026-09-02）。中身は返さない。
    // ⚠️ プレビューの枠は砂箱に入れてあり、URL に合言葉を付けない。付けると
    // 中の文書が自分の location から読み取って外へ持ち出せてしまう（画像の読み込みは
    // CSP の connect-src では止まらない）。そこで**親がここで1回だけ**合言葉を見せ、
    // 以降はクッキー（HttpOnly・Path=/preview/）で通す。
    if (p === '/preview/') {
      res.writeHead(204, {
        'cache-control': 'no-store',
        'referrer-policy': 'no-referrer',
        'set-cookie': `tsumiki_t=${encodeURIComponent(TOKEN)}; Path=/preview/; Max-Age=2592000; HttpOnly; SameSite=Lax`,
      });
      return res.end();
    }

    let rel;
    try { rel = decodeURIComponent(p.slice('/preview/'.length)); }
    catch (e) { return send(res, 400, 'bad path', 'text/plain; charset=utf-8'); }

    const full = path.resolve(PREVIEW_ROOT, rel);
    let real, rootReal, st;
    try {
      rootReal = await within(fsp.realpath(PREVIEW_ROOT), 4000, 'iCloud');
      real = await within(fsp.realpath(full), 4000, 'iCloud');
    } catch (e) {
      return send(res, 404, 'ありません', 'text/plain; charset=utf-8');
    }
    // シンボリックリンクを辿った先が外なら拒否する（Kodai そのもの・隣の 05_Personal なども）
    if (!previewRealOk(real, rootReal, false)) {
      return send(res, 403, '置き場の外は開けません', 'text/plain; charset=utf-8');
    }
    try { st = await within(fsp.stat(real), 4000, 'iCloud'); } catch (e) {
      return send(res, 404, 'ありません', 'text/plain; charset=utf-8');
    }
    if (st.isDirectory()) return send(res, 404, 'フォルダは開けません', 'text/plain; charset=utf-8');

    // 一覧に出す小さな写し。**わざと同じ /preview/ の道に相乗りさせる**＝
    // 置き場の外を弾く守りも、合言葉のクッキーも、すでにここで効いている。
    // 作れなかったときは元の絵をそのまま配る（サムネイルが出ないだけ）。
    // ⚠️ 画面側は ?v=<更新時刻> を付けて呼ぶ。写しの名前にも更新時刻が入っているので、
    //    絵を描き直したら別の写しになり、古いものが残り続けることはない
    // 本体がクラウドだけにあるなら、先に降ろしてもらう。
    // ここを入れるまで、置き場の9割は開いても中身が来なかった（2026-09-04）
    await ensureLocal(real, st);

    let serving = real;
    let servingType = null;
    if (url.searchParams.get('thumb') && THUMBABLE_RE.test(real)) {
      const t = await makeThumb(real, st).catch(() => null);
      if (t) {
        serving = t;
        servingType = t.endsWith('.jpg') ? 'image/jpeg' : 'image/png';
      }
    }

    const type = servingType
      || PREVIEW_MIME[path.extname(real).toLowerCase()] || 'application/octet-stream';
    const headers = {
      'content-type': type,
      // 元の絵は毎回取りに行く（描き直しがすぐ映る）。写しは URL に更新時刻が
      // 入っていて、絵が変われば URL も変わるので、端末に置いておいてよい
      'cache-control': serving === real ? 'no-store' : 'private, max-age=604800',
      'x-content-type-options': 'nosniff',
      // 制作物から外のリンク・画像へ出るとき、元の URL（合言葉つきのことがある）を渡さない
      'referrer-policy': 'no-referrer',
      // ⚠️ ここで配るものは**アプリと同じ出どころ（オリジン）**で開く。つまり
      // 制作物の中の JavaScript から、このサーバの /api/send がそのまま叩ける＝
      // 開いただけで、どれかの席に好きな文字を打てる（2026-09-01 点検で判明）。
      // 自分で作ったものだけを置いているうちは無害だが、外からもらった HTML を
      // つみき出力に置いて開くと成立してしまう。
      // 通信の口を閉じて塞ぐ：connect-src が fetch/XHR/sendBeacon/WebSocket を、
      // form-action がフォーム送信を止める。POST を送る道はこれで全部ふさがる
      // （<img> は GET しか出せず、返事の中身も読めない）。
      // 見た目には触らない＝絵も字も枠も今までどおり出る
      'content-security-policy': "connect-src 'none'; form-action 'none'",
    };
    if (url.searchParams.get('t')) {
      // クッキーの届く先も /preview/ の中だけにする。Path=/ だと、制作物からの
      // 問い合わせにも合言葉が付いていた（上を塞いだうえでの、もう一枚）
      headers['set-cookie'] =
        `tsumiki_t=${encodeURIComponent(TOKEN)}; Path=/preview/; Max-Age=2592000; HttpOnly; SameSite=Lax`;
    }
    res.writeHead(200, headers);
    // ⚠️ 読み出しの失敗をここで受ける（2026-09-02）。iCloud にまだ落ちてきていない
    // ファイルを読むと EDEADLK（`Unknown system error -11`）で失敗することがあり、
    // 受け手が無いと uncaughtException まで飛んでログが汚れる（実際に出た）。
    // 見出しはもう送ってしまっているので、あとは黙って切るしかない
    const rs = fs.createReadStream(serving);
    rs.on('error', (e) => {
      console.log('preview 読めません: ' + String(e && e.message).slice(0, 80));
      try { res.destroy(); } catch (e2) {}
    });
    rs.pipe(res);
    return;
  }

  if (!p.startsWith('/api/')) return serveStatic(req, res, p);

  if (!authed(req, url)) return json(res, 401, { error: 'unauthorized' });

  try {
    // 全セッションの状態一覧
    if (p === '/api/state' && req.method === 'GET') {
      // 一覧そのものが返らないときは、前に分かっていた席の名前でしのぐ。
      // ここで空の配列を返すと、画面が「まだ作業場所がありません」に化けてしまう
      const listed = await within(listSessions(), LIST_MS, 'tmux の一覧').catch(() => null);
      const sessions = listed ? listed.sessions
        : newestFirst(Array.from(lastSeat.values()).map((r) => ({ name: r.name, window: r.window, activity: 0, model: r.model, created: r.created })));
      // ⚠️ 席ごとを**同時に**調べる（2026-09-02）。それまでは席の数だけ直列に
      // tmux を起こしていて、1回に 1+2N 本（席5つで11本）。1本の天井は5秒で、
      // 全体の締め切りは無かった。Mac が重いと /api/state だけで3〜20秒かかり、
      // 画面は「つながっています」のまま数十秒止まって見える。
      // 実測（席6つ）：直列 40ms → 同時実行 9ms。重いときの差はもっと開く。
      // さらに席ごとに締め切りを置き、間に合わない席があっても
      // **その席だけ**前回の値に落として、全体は返す（1席のつまりで全部を止めない）。
      const deadline = Date.now() + SEAT_MS;
      const out = await Promise.all(sessions.map((s) => within(seatState(s, deadline), SEAT_MS, '席の読み取り')
        .then((row) => {
          // 読めた＝札は本物。前に「しのいでいた」なら、そこも戻す
          if (staleSeat.delete(s.name)) console.log(`state ${s.name} が読めるようになった`);
          return row;
        })
        .catch(() => {
          // 間に合わなかった席は、前に分かっていた姿を出す。ただし **stale の印を付ける**。
          // 印が無いと、固まった席の札が「待機」のまま自信ありげに出続ける
          // ＝この塊の目的（止まったら止まったと分かる）と逆になる（2026-09-02 レビュー指摘）
          const last = lastSeat.get(s.name);
          // ログは毎周期ではなく、状態が変わったときだけ（1.5秒ごとに1行たまるのを防ぐ）
          if (!staleSeat.has(s.name)) {
            staleSeat.add(s.name);
            console.log(`state ${s.name} が ${SEAT_MS}ms で返らない → 前の値でしのぐ`);
          }
          // 初めて見る席は「作業中」に倒す＝消えるより消せないほうが軽い（README）
          const base = last || { name: s.name, window: s.window, status: 'busy', quietMs: 0,
            kind: 'shell', command: '', title: s.label || s.name, label: s.label || '',
            auto: s.name, model: s.model, preview: '' };
          // 名札だけは前の値に落とさない。一覧が読めた回は名札も一緒に読めていて、
          // ここで古い名札に戻すと「名前を変えたのに変わらない」になる
          // （席が詰まっている＝いちばん名前で見分けたいとき、に効く）
          const fresh = s.label === undefined ? {}
            : { label: s.label, title: s.label || base.auto || base.title, keep: !!s.keep };
          return Object.assign({}, base, fresh, { stale: true });
        })));
      // メモは**いま並んでいる席のぶんだけ**乗せる（全部だと巡回のたびに
      // 畳んだ席のぶんまで運ぶことになる）。値は文字だけ＝画面側は .text を見ない
      const memoOut = {};
      for (const st of out) {
        const t = memoOf(st.name, st.created);
        if (t) memoOut[st.name] = t;
      }
      return jsonZ(req, res, 200, {
        sessions: out, usage: usageSnapshot(), usageWait: usageWaitInfo(),
        battery: batterySnapshot(), auth: authSnapshot(), memos: memoOut, lock: LOCK.snapshot(),
        agents: agentNames(),
        version: currentVersion(), now: Date.now(),
      });
    }

    // 1セッションの画面
    // ⚠️ 画面の吹き出しの札は 2026-11-29 に外した（本人が使っていなかった）。いま呼び出し元は無い。
    // 札を戻せばそのまま使えるので残してある（README「今すぐ送る・/compact」）
    if (p === '/api/asked' && req.method === 'GET') {
      const name = url.searchParams.get('name') || '';
      if (!NAME_RE.test(name)) return json(res, 400, { error: 'bad name' });
      const file = transcriptOf(name);
      if (!file) return json(res, 404, { error: 'この席の会話の記録が見つかりません' });
      try { return json(res, 200, { items: readAsked(file) }); }
      catch (e) { return json(res, 500, { error: String(e.message).slice(0, 200) }); }
    }

    if (p === '/api/pane' && req.method === 'GET') {
      const name = url.searchParams.get('name') || '';
      const lines = Number(url.searchParams.get('lines') || 400);
      // ⚠️ ここにも締め切りを置く（2026-09-02）。resize + capture 2本で最悪15秒かかり、
      // いちばん見たい画面だけが守られていなかった。間に合わなければ理由を返して、
      // 画面側は残してある写しでしのぐ（黙って固まるより、理由が出るほうがよい）
      const body = (async () => {
        // 見ている端末に入る桁数。画面側が実測して送ってくる（送ってこなければ触らない）
        if (url.searchParams.has('cols')) await resizeWindow(name, url.searchParams.get('cols'));
        else await checkFull(name);
        const text = await captureHistory(name, lines);
        if (text === null) return null;
        const { status, quietMs } = judge(name, (await captureScreenShared(name)) || '');
        // 入力欄に出ている候補（薄い字の下書き）。無ければ null
        const sug = await readSuggestion(name, text);
        // いま何桁で描かれているか。幅を決めるのは最後に触った端末だけなので、
        // 見ているだけの端末は自分の幅と違う画面を受け取る（URL の継ぎ直しに要る）
        const cols = await windowWidth(name);
        return { name, text, status, quietMs, sug, cols };
      })();
      let got;
      try { got = await within(body, PANE_MS, '画面の読み取り'); }
      catch (e) { return json(res, 503, { error: 'Mac が画面を返しません（' + Math.round(PANE_MS / 1000) + '秒待ちました）' }); }
      if (got === null) return json(res, 404, { error: 'no such session' });
      return jsonZ(req, res, 200, got);
    }

    // ------------------------------------------------ 出先からログインし直す
    //
    // ログインの寿命は延ばせないので、切れたときに**その場で入り直せる**道を作る。
    //   POST /api/login    … その席に `/login` を打つ
    //   GET  /api/loginurl … 画面に出たサインインのURLを拾って返す
    // サインインそのものは iPhone のブラウザで本人が行う。出てきたコードを
    // 貼り戻すのは今までどおり /api/send（本文はログに残さない）。
    if (p === '/api/relogin') {
      // 席を使わない道（lib/relogin.js）。下の /api/login は予備として残す
      if (req.method === 'GET') return json(res, 200, relogin.view());
      if (req.method === 'POST') {
        const body = await readBody(req);
        if (body.action === 'start') return json(res, 200, relogin.start());
        if (body.action === 'restart') return json(res, 200, relogin.restart());
        if (body.action === 'code') {
          if (relogin.view().state === 'url') reloginFrom = (authCache.value && authCache.value.deadline) || 0;
          const r = relogin.submit(String(body.code || '').slice(0, 2000));   // 中身はログに残さない
          return r.ok ? json(res, 200, relogin.view()) : json(res, 409, { error: r.error });
        }
        return json(res, 400, { error: 'bad action' });
      }
    }

    if (p === '/api/login' && req.method === 'POST') {
      const body = await readBody(req);
      const name = String(body.name || '');
      if (!NAME_RE.test(name)) return json(res, 400, { error: 'bad name' });
      // 選ぶ画面（許可など）が開いていたら打たない。続く Enter でいちばん上の答えを選んでしまう（反証役）
      const cmd = await tmux(['display', '-p', '-t', '=' + name + ':', '#{pane_current_command}']);
      if (cmd.ok && kindOf(cmd.out.trim()) === 'claude') {
        let why = choiceOpen(await captureScreen(name));
        if (why === 'nobox') { await redrawSeat(name); why = choiceOpen(await captureScreen(name)); }
        if (why) {
          console.log(`login ${name} 止めた（${why}）`);
          return json(res, 409, { error: BLOCK_MSG[why] });
        }
      }
      // コードを貼る欄が開いていたら打たない。`/login` がコードとして送られてしまう（反証役）
      if (AUTH.pasteOpen(await captureScreen(name))) {
        console.log(`login ${name} 止めた（コードを貼る欄が開いている）`);
        return json(res, 409, { error: 'ログインの途中です。コードを貼ってください' });
      }
      console.log(`login ${name} に /login を打つ`);
      const r = await tmux(['send-keys', '-t', '=' + name + ':', '-l', '--', sendKeysArg('/login')]);
      if (!r.ok) return json(res, 500, { error: r.err.slice(0, 200) });
      const e = await tmux(['send-keys', '-t', '=' + name + ':', 'Enter']);
      if (!e.ok) return json(res, 500, { error: e.err.slice(0, 200) });
      forgetScreen(name);   // 打った直後に見に行くので、撮り置きは捨てる
      pickLoginMethod(name);   // 待たない（URLを拾う巡回は iPhone 側が別に回す）
      return json(res, 200, { ok: true });
    }

    if (p === '/api/loginurl' && req.method === 'GET') {
      const name = url.searchParams.get('name') || '';
      if (!NAME_RE.test(name)) return json(res, 400, { error: 'bad name' });
      // -J は tmux の折り返しをつなぐだけ。Claude Code は自分で改行してURLを出すので
      // それではつながらない（2026-09-05・11-24 実測）。つなぎ直しは AUTH.findLoginUrl がする
      const r = await tmux(['capture-pane', '-p', '-J', '-t', '=' + name + ':', '-S', '-200']);
      if (!r.ok) return json(res, 500, { error: r.err.slice(0, 200) });
      // 通った画面なら Enter を押して、期限を今すぐ読み直す（5分待たずに帯を変える）。
      // ⚠️ Claude の席のときだけ（シェルの席に同じ文が出ていても押さない）。
      //    押せなかったら done にしない＝届いていないのに「通りました」と言わない（反証役）
      let done = false;
      if (AUTH.loginDone(r.out)) {
        const cmd = await tmux(['display', '-p', '-t', '=' + name + ':', '#{pane_current_command}']);
        if (cmd.ok && kindOf(cmd.out.trim()) === 'claude') {
          const e = await tmux(['send-keys', '-t', '=' + name + ':', 'Enter']);
          console.log(`login ${name} 通った画面で Enter を押した${e.ok ? '' : '（失敗）'}`);
          forgetScreen(name);
          if (e.ok) {
            done = true;
            authRenewPending = true;
            authRefreshNow();
          }
        }
      }
      return json(res, 200, { url: done ? null : AUTH.findLoginUrl(r.out), done: done,
        paste: AUTH.pasteOpen(r.out), auth: authSnapshot() });
    }

    // 文字を送る（末尾で Enter を打つかは enter フラグ）
    if (p === '/api/send' && req.method === 'POST') {
      const body = await readBody(req, SEND_LIMIT);
      const name = String(body.name || '');
      if (!NAME_RE.test(name)) return json(res, 400, { error: 'bad name' });
      let text = String(body.text || '').replace(/\r\n?/g, '\n');
      // 入力欄から送った文だけの手当て（キー行の数字・候補の帯は通らない）。Claude の席に限る
      // nodraft は box なしで渡されても見張る（見張りを飛ばして送る穴を作らない）
      if ((body.box || body.nodraft) && text) {
        const cmd = await tmux(['display', '-p', '-t', '=' + name + ':', '#{pane_current_command}']);
        if (!cmd.ok && body.nodraft) {
          console.log(`send ${name} 止めた（席の種類を読めない）`);
          return json(res, 409, { error: BLOCK_MSG.noscreen });
        }
        if (cmd.ok && kindOf(cmd.out.trim()) === 'claude') {
          let why = choiceOpen(await captureScreen(name));
          // 入力欄を見失った＝描き崩れのことがある。一度描き直させて見直す（→ redrawSeat）
          if (why === 'nobox') {
            await redrawSeat(name);
            why = choiceOpen(await captureScreen(name));
            console.log(`send ${name} 入力欄が見えないので描き直した→${why || '通す'}`);
          }
          if (!why && body.nodraft && await hasDraft(name)) why = 'draft';
          if (why) {
            console.log(`send ${name} 止めた（${why}）`);
            return json(res, 409, { error: BLOCK_MSG[why] });
          }
          // 行末の `\` は Claude Code では「改行を入れる」の合図＝Enter が送信にならず、
          // 文が入力欄に残ったままになる（`C:\temp\` で実測）。空白を1つ足すと送信になる
          if (body.enter && text.endsWith('\\')) text += ' ';
        } else if (body.nodraft) {
          // hold の指示文は Claude の席にだけ送る。画面の席の種類が古いまま押された
          // （Claude を抜けた直後など）ときは、素のシェルに日本語を流さないようここでも止める
          console.log(`send ${name} 止めた（claude でない）`);
          return json(res, 409, { error: BLOCK_MSG.shell });
        }
      }
      const lines = text ? text.split('\n').length : 0;
      // 「押したのに効かない」を後から追えるようにする。ただし本文は残さない。
      // ⚠️ 以前は8文字以下なら中身を丸ごと出していた（数字ボタンの調査のため）。
      // それだと短い合言葉のようなものまでログに残る（2026-09-01 点検で判明）。
      // 中身を出すのは、調べたい対象そのものである「番号」だけにする
      const shown = /^[0-9]{1,2}$/.test(text) ? JSON.stringify(text) : text.length + '文字';
      console.log(`send ${name} ${shown}${lines > 1 ? '/' + lines + '行' : ''}${body.enter ? ' +Enter' : ''}`);
      // 長い1行も控え経由にする（2026-09-02）。tmux は引数をサーバーへ渡すときの
      // 電文に上限があり、**改行を含まない本文は約16.3KBで `command too long` になって
      // 500 になる**（実測：16,000B は通る／16,400B から落ちる）。上限を 8MB に上げても
      // ここは通らないので、大きい1行は標準入力で渡す load-buffer に寄せる。
      // ⚠️ 短い1行は今までどおり send-keys のまま（貼り付け方式が変わると見え方が
      // 変わりうるため。数字キーの「1」もここを通る）。境目は上限の半分で余裕を取る。
      const bigLine = Buffer.byteLength(text, 'utf8') > SEND_ARGV_MAX;
      // タブ入りの1行も貼り付けで入れる。send-keys だと Tab キーとして押されて字が消える
      // （Claude Code の入力欄では Tab は候補の受け入れ＝本文に入らない。実測）
      if (lines > 1 || bigLine || text.includes('\t')) {
        // 複数行は「角括弧ペースト」で入れる（-p）。素直に送ると、改行のたびに
        // Enter を押したのと同じ＝1行ごとに実行されてしまう（2026-08-13 実測）。
        // 名前つきの控えに置いて、貼ったら消す（-d）＝tmux の貼り付け履歴を汚さない
        const buf = nextPasteBuf();
        const r = await tmuxStdin(['load-buffer', '-b', buf, '-'], text);
        if (!r.ok) {
          await tmux(['delete-buffer', '-b', buf]);   // 途中まで作られた分の片付け（無ければ何もしない）
          return json(res, 500, { error: r.err.slice(0, 200) });
        }
        const p = await tmux(['paste-buffer', '-b', buf, '-d', '-p', '-t', '=' + name + ':']);
        if (!p.ok) {
          await tmux(['delete-buffer', '-b', buf]);   // 貼れなかった控えを残さない
          return json(res, 500, { error: p.err.slice(0, 200) });
        }
      } else if (text) {
        // ⚠️ 引数の終わり印（--）と末尾セミコロンの二重エスケープが要る。
        // 詳しくは sendKeysArg のコメント（2026-09-02 点検で判明した2件）
        const r = await tmux(['send-keys', '-t', '=' + name + ':', '-l', '--', sendKeysArg(text)]);
        if (!r.ok) return json(res, 500, { error: r.err.slice(0, 200) });
      }
      if (body.enter) await tmux(['send-keys', '-t', '=' + name + ':', 'Enter']);
      // ⚠️ ここで中断の札に触らないこと。札は unhold を押すまで立てたままにする
      //    （前は送ると自動で降ろしていた。勝手に剥がれるのをやめたのが 2026-09-04）
      forgetScreen(name);   // 送った直後に見に行くので、撮り置きは捨てる
      return json(res, 200, { ok: true });
    }

    // 特殊キーを送る（Escape / C-c / Up など tmux のキー名）
    if (p === '/api/key' && req.method === 'POST') {
      const body = await readBody(req);
      const name = String(body.name || '');
      const key = String(body.key || '');
      if (!NAME_RE.test(name)) return json(res, 400, { error: 'bad name' });
      if (!/^[A-Za-z0-9_-]{1,12}$/.test(key)) return json(res, 400, { error: 'bad key' });
      console.log(`key ${name} ${key}`);
      // キー名にも引数の終わり印を入れる。`-` 始まりの12字は上の正規表現を通ってしまい、
      // tmux が旗として読んで 500 になる（/api/send と同じ穴。2026-09-02）。
      // Up / C-u / Escape / Enter が `--` 付きでも効くことは実測ずみ
      const r = await tmux(['send-keys', '-t', '=' + name + ':', '--', key]);
      forgetScreen(name);
      return json(res, r.ok ? 200 : 500, r.ok ? { ok: true } : { error: r.err.slice(0, 200) });
    }

    // 中断の札を立てる／降ろす。**札を動かす唯一の口**（画面の hold / unhold）。
    // ⚠️ tmux には何も送らない。止めるのも続けるのも、あなたが自分でやる。
    //    ここが変えるのは「タブの縁が青いかどうか」だけ
    if (p === '/api/pause' && req.method === 'POST') {
      const body = await readBody(req);
      const name = String(body.name || '');
      if (!NAME_RE.test(name)) return json(res, 400, { error: 'bad name' });
      const on = body.on !== false;
      // 席に書いてから写しを直す。書けなくても写しは直す（縁の色はすぐ変わって
      // ほしい）が、その席はサーバーの入れ替えで札が落ちる。
      // ⚠️ 席は `=名前:` で指す（2026-10-12 に直した）。素の名前だと、その席が無いとき
      //    tmux は**頭が同じ別の席**を探して書く（work1 宛てが work10 に効く。tmux 3.7b で実測）。
      //    以前ここに「`=名前:` は set-option では使えない」と書いていたが、今の tmux では使える
      const w = on ? await tmux(['set-option', '-t', '=' + name + ':', HOLD_OPT, '1'])
                   : await tmux(['set-option', '-t', '=' + name + ':', '-u', HOLD_OPT]);
      if (on) pausedSeat.add(name); else pausedSeat.delete(name);
      console.log(`pause ${name} ${on ? 'on' : 'off'}${w.ok ? '' : ' (席に書けず・写しだけ)'}`);
      forgetScreen(name);   // すぐ見に行くので撮り置きは捨てる
      return json(res, 200, { ok: true });
    }

    // 保護の札を付ける／外す。tmux の中へは何も送らない。
    // 変わるのは「札に鍵が付くか」と「まとめて終わらせるで残るか」の2つだけ
    if (p === '/api/keep' && req.method === 'POST') {
      const body = await readBody(req);
      const name = String(body.name || '');
      if (!NAME_RE.test(name)) return json(res, 400, { error: 'bad name' });
      const on = body.on !== false;
      // 中断と違って写しを持たないので、書けなかったら失敗で返す
      // （「保護したつもりで消える」がいちばん困る）
      const w = on ? await tmux(['set-option', '-t', '=' + name + ':', KEEP_OPT, '1'])
                   : await tmux(['set-option', '-t', '=' + name + ':', '-u', KEEP_OPT]);
      if (!w.ok) return json(res, 500, { error: w.err.slice(0, 200) });
      const last = lastSeat.get(name);
      if (last) last.keep = on;
      console.log(`keep ${name} ${on ? 'on' : 'off'}`);
      return json(res, 200, { ok: true, keep: on });
    }

    // 許可のしかた（バイパスかどうか）を切り替える。
    // ⚠️ ここは**唯一 tmux の中へキーを送る「設定」の口**。送るのは shift+tab だけで、
    //    文字は1つも入らない（打ちかけの文が汚れない）。
    // ⚠️ 返事を待って止まっている席では受けない。箱（許可ダイアログ・選択肢）が
    //    出ているあいだの shift+tab がどう読まれるかは、その箱しだいで決まる。
    //    間違って選んでしまうと取り消せないので、先に答えてもらう（A層 P0）。
    if (p === '/api/perm' && req.method === 'POST') {
      const body = await readBody(req);
      const name = String(body.name || '');
      const mode = String(body.mode || '');
      if (!NAME_RE.test(name)) return json(res, 400, { error: 'bad name' });
      if (PERM_MODES.indexOf(mode) < 0) return json(res, 400, { error: 'bad mode' });
      const last = lastSeat.get(name);
      if (last && last.status === 'waiting') {
        return json(res, 409, { error: 'いま返事を待っています。先に答えてから変えてください' });
      }
      console.log(`perm ${name} -> ${mode}`);
      forgetScreen(name);     // 押す前の撮り置きは捨てる（1つ前の字で判断しない）
      const r = await setPermMode(name, mode);
      forgetScreen(name);     // 押したあとも捨てる。次の巡回は撮り直す
      // 写しにも今すぐ書く＝次の巡回（1.5秒後）を待たずに札の印が変わる
      if (last && r.mode) last.perm = r.mode;
      if (!r.ok) return json(res, 409, { error: r.error, mode: r.mode });
      return json(res, 200, { ok: true, mode: r.mode });
    }

    // 席に名札を付ける／外す。tmux の席の名前（work1）は変えない。
    // ⚠️ 席の名前を変えないのは、あれが全部の口（送る・見る・畳む）で席を指す
    //    合鍵で、画面側も localStorage もその字で覚えているため。名前そのものを
    //    変えると、開きっぱなしのスマホが古い名前を呼び続けて「押しても効かない」になる。
    //    見た目だけ変えたい、が本当にしたいことなので、別の場所（TITLE_OPT）に置く。
    // 空文字を送ると名札を外す＝Claude Code の自動題名に戻る
    // 席ごとの短いメモ。**tmux には触らない**（この席に何も送らない）。
    // 空の字で送られてきたら「消した」＝その席のメモを落とす
    // 入力欄で変換が切れたときの足あと（2026-10-04）。iPhone が「変換なしで仮名が入った」のを見たら、
    // 直前に起きたことの名前を送ってくる。打った字は来ない。ログに1行残すだけ
    if (p === '/api/imelog' && req.method === 'POST') {
      const body = (await readBody(req, 8 * 1024)) || {};
      // 制御文字（改行・ESC など）は空白に＝ログの1行を偽れない・端末の色を変えられない
      // 向きを変える見えない字（U+202E など）も空白に＝ログの見た目を入れ替えられない
      const clean = (x, n) => String(x == null ? '' : x).replace(/[\x00-\x1f\x7f\u2028\u2029\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').slice(0, n);
      const trail = (Array.isArray(body.trail) ? body.trail : []).slice(-30).map((x) => clean(x, 40));
      const shapes = (Array.isArray(body.shapes) ? body.shapes : []).slice(-60).map((x) => clean(x, 30));
      console.log(`ime ${clean(body.kind, 30) || '変換が切れた'}（起動から${Number(body.up) || 0}秒・`
        + `${body.standalone ? 'ホーム画面' : 'Safari'}・${body.secure ? 'https' : 'http'}・`
        + `${body.clip ? 'clipboardあり' : 'clipboardなし'}） 直前: ${trail.join(' → ')} ／ 形: ${shapes.join(' ')} ／ ${clean(body.ua, 200)}`);
      return json(res, 200, { ok: true });
    }

    if (p === '/api/memo' && req.method === 'POST') {
      const body = await readBody(req);
      const name = String(body.name || '');
      if (!NAME_RE.test(name)) return json(res, 400, { error: 'bad name' });
      const text = cleanMemo(body.text);
      // 中身はログに残さない（/api/send・/api/rename と同じ考え）
      console.log(`memo ${name} ${text ? text.length + '文字' : '消した'}`);
      // 誕生時刻は巡回で読めている写し（lastSeat）から引く。写しに無いときだけ
      // 席そのものに1回聞く（畳まれた席あての送り直しなら 0 が返り、次に同じ名前で
      // 生まれた席には出ない）。打ち終えたときにしか通らない口なので、ここで
      // tmux を1本起こしても巡回の重さには効かない。読むだけ＝席には何も送らない
      let born = (lastSeat.get(name) || {}).created || 0;
      if (text && !born) born = await seatBorn(name);
      if (text) memos[name] = { text, at: Date.now(), born };
      else delete memos[name];
      memoSave();
      return json(res, 200, { ok: true, text });
    }

    if (p === '/api/rename' && req.method === 'POST') {
      const body = await readBody(req);
      const name = String(body.name || '');
      if (!NAME_RE.test(name)) return json(res, 400, { error: 'bad name' });
      const label = cleanLabel(body.label);
      // 中身はログに残さない（お客様の名前を打つ場所になりうる。/api/send と同じ考え）
      console.log(`rename ${name} ${label ? label.length + '文字' : '自動題名に戻す'}`);
      // 席は `=名前:` で指す（素の名前だと、席が無いとき頭が同じ別の席の名札を書き換える。
      // 2026-10-12 実測・/api/pause の注記と同じ）。
      // 名札は自由な字なので `--` を必ず置く。`-x …` のような字が旗として読まれると
      // 500 になる（/api/send・/api/key で同じ穴を踏んでいる。2026-09-02）
      const r = label
        ? await tmux(['set-option', '-t', '=' + name + ':', '--', TITLE_OPT, label])
        : await tmux(['set-option', '-t', '=' + name + ':', '-u', TITLE_OPT]);
      // 席が畳まれた直後にここへ来ることがある。tmux の英語をそのまま出しても
      // 出先では読めないので、その一件だけ日本語にする（/api/new と同じ扱い）
      if (!r.ok) {
        const gone = /no such session/i.test(r.err);
        return json(res, gone ? 404 : 500,
          { error: gone ? name + ' はもうありません' : r.err.slice(0, 200) });
      }
      // 手元の写しも今すぐ直す。次の巡回を待たずに札が変わって見える
      const last = lastSeat.get(name);
      if (last) { last.label = label; last.title = label || last.auto || last.name; }
      return json(res, 200, { ok: true, label });
    }

    // セッションを作る。run:'claude' なら作った直後に Claude Code を起動する
    // （素のシェルを作るだけだと、AI に話しかけたつもりでシェルに打ってしまう）
    if (p === '/api/new' && req.method === 'POST') {
      const body = await readBody(req);
      const name = String(body.name || '');
      if (!NAME_RE.test(name)) return json(res, 400, { error: 'bad name' });
      const cwd = body.dir === 'home' ? os.homedir() : path.join(os.homedir(), '制作物');
      // 同じ名前で作りにくると tmux が duplicate session で落ちる。
      // 画面には「失敗: http 500」しか出ないので、その一件だけは日本語で返す。
      const listed = await listSessions();
      if (listed.ok && listed.sessions.some((s) => s.name === name)) {
        return json(res, 409, { error: name + ' は既にあります' });
      }
      // 作るときから寸法を指定する。あとで resize しても、それまでに流れた行は
      // 80桁で折り返された形のまま履歴に残ってしまうため（tmux は組み直さない）
      const cols = clampCols(body.cols) || COLS_DEFAULT;
      sized.set(name, cols);
      forgetSeat(name);     // 同じ名前の前の住人の姿・画面を持ち越さない
      prev.delete(name);
      const full = FULLSCREEN && body.run === 'claude';
      const r = await tmux(['new-session', '-d', '-s', name, '-x', String(cols), '-y', String(full ? ROWS_FULL : ROWS),
        '-c', fs.existsSync(cwd) ? cwd : os.homedir()]);
      if (!r.ok) { sized.delete(name); return json(res, 500, { error: r.err.slice(0, 200) }); }
      await fixEmojiWidths();   // 席を作ると tmux が起き直すことがある＝入れ直す
      if (full) await tmux(['set-option', '-t', '=' + name + ':', FULL_OPT, '1']);
      if (body.run === 'claude') {
        // スマホからは「これ実行していい？」に毎回答えるのが現実的でないので、
        // このアプリから作るセッションは最初から編集をバイパスで起動する。
        // 許可を求めて止まらなくなる＝返答待ちの通知もほぼ飛ばなくなる。
        // モデルは選ばれていれば足す。知らない名前は黙って無視して、
        // 素の設定で起動する（起動できないより、いつも通り起動するほうがまし）
        const model = String(body.model || '');
        const known = MODELS.indexOf(model) >= 0;
        const cmd = (full ? FULL_ENV : '') + (known ? CLAUDE_CMD + ' --model ' + model : CLAUDE_CMD);
        // どのモデルで始めたかを席に書いておく（一覧の札に出すため）。
        // ここだけ `=名前` の指定が使えないので素の名前で指す。名前は NAME_RE を
        // 通っていて、tmux は完全一致を先に見るので、別の席に付くことはない。
        if (known) await tmux(['set-option', '-t', '=' + name + ':', MODEL_OPT, model]);
        await tmux(['send-keys', '-t', '=' + name + ':', '-l', cmd]);
        await tmux(['send-keys', '-t', '=' + name + ':', 'Enter']);
      }
      return json(res, 200, { ok: true });
    }

    // タスクの見直し（iPhone のショートカットのボタン1つから・2026-09-25）。
    // 新しい席で Claude を起動し、最初の指示として `/task-minaoshi` を渡す。
    // 起動の引数で渡すので「Claude の入力欄が出るまで待ってから送る」待ち合わせが要らない。
    // ⚠️ 送る文は固定。本文を受け取らない（ボタンの口から任意の指示を流せないように）
    if (p === '/api/minaoshi' && req.method === 'POST') {
      const pad = (n) => String(n).padStart(2, '0');
      const d = new Date();
      const name = `minaoshi-${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
      const listed = await listSessions();
      // 同じ分に2回押したら2つ目は作らない（書き込みの二重は asa.py の鍵でも止まる）
      if (listed.ok && listed.sessions.some((s) => s.name === name)) {
        const msg = 'いま始めたところです（' + name + '）';
        return json(res, 409, { error: msg, msg });
      }
      sized.set(name, COLS_DEFAULT);
      forgetSeat(name);
      prev.delete(name);
      const cwd = path.join(os.homedir(), '制作物');
      const r = await tmux(['new-session', '-d', '-s', name, '-x', String(COLS_DEFAULT), '-y', String(FULLSCREEN ? ROWS_FULL : ROWS),
        '-c', fs.existsSync(cwd) ? cwd : os.homedir()]);
      if (r.ok) await fixEmojiWidths();
      if (r.ok && FULLSCREEN) await tmux(['set-option', '-t', '=' + name + ':', FULL_OPT, '1']);
      if (!r.ok) {
        sized.delete(name);
        return json(res, 500, { error: r.err.slice(0, 200), msg: '席を作れませんでした（' + r.err.slice(0, 80) + '）' });
      }
      await tmux(['send-keys', '-t', '=' + name + ':', '-l', (FULLSCREEN ? FULL_ENV : '') + CLAUDE_CMD + " '/task-minaoshi'"]);
      await tmux(['send-keys', '-t', '=' + name + ':', 'Enter']);
      console.log('minaoshi ' + name);
      // ショートカットは msg だけを画面に出す（成功も失敗も同じ鍵）
      return json(res, 200, { ok: true, name, msg: 'タスクの見直しを始めました（' + name + '）' });
    }

    // 制作物の一覧。3つの顔を1本の口で返す
    //   ?q=…    名前でさがす（置き場ぜんぶ）
    //   ?dir=…  そのフォルダの中（dir= の空は一番上）
    //   なし    さいきん（新しい順のベタ並び）
    // entries は3つとも同じ形にしてある＝画面側は1つの描き方で済む。
    // files は古い画面（端末に写しが残っている版）のための置き土産。
    if (p === '/api/files' && req.method === 'GET') {
      const q = String(url.searchParams.get('q') || '').trim();
      try {
        if (q) {
          const entries = await within(searchFiles(q, 200), 8000, 'iCloud の読み込み');
          return json(res, 200, { root: PREVIEW_ROOT, mode: 'search', q, entries });
        }
        if (url.searchParams.has('dir')) {
          const rel = String(url.searchParams.get('dir') || '');
          const r = await within(browseDir(rel), 8000, 'iCloud の読み込み');
          if (!r) return json(res, 404, { error: 'そのフォルダはありません' });
          return json(res, 200, { root: PREVIEW_ROOT, mode: 'browse', dir: r.dir, entries: r.entries });
        }
        // ?fresh=1 … 引っぱって更新。手元の写しを捨てて集め直す
        const r = await within(recentFiles(url.searchParams.has('fresh')),
          RECENT_BUDGET_MS + 2500, 'iCloud の読み込み');
        const entries = clumpRecent(r.list, 150);
        // files は古い画面（端末に写しが残っている版）のための置き土産。
        // ⚠️ 畳んだ行からではなく**元の一覧から**作る。entries から作ると、
        //    かたまりに入った数百件が古い画面から丸ごと消える
        const files = r.list.slice(0, 120)
          .map((f) => ({ rel: f.rel, mtime: f.mtime, size: f.size }));
        return json(res, 200, {
          root: PREVIEW_ROOT, mode: 'recent', files, entries,
          partial: r.partial, deep: r.deep || 0, total: r.list.length,
        });
      } catch (e) {
        // ⚠️ 「読み込めませんでした」で終わらせない。ここで見分けて、
        //    何をすればいいかまで返す（2026-09-04 の30分をもう一度やらないため）
        const why = await diagnosePreviewRoot().catch(() => 'slow');
        console.log('制作物の一覧が返りません: ' + why + ' / ' + String(e.message).slice(0, 80));
        return json(res, 504, { error: previewTrouble(why), why });
      }
    }

    // 画面に出ている「名前」を、開ける場所の候補に変える口。
    //
    // 履歴を遡って `使い方.png` を見つけたとき、その字を押せば開く。そのための照合。
    // 画面側は**まだ知らない名前だけ**をまとめて聞いてくる（同じ名前を二度聞かない）。
    // 押したときは、その名前1つだけでもう一度聞いてくる（開く先は押した時点で決める）。
    //
    // ⚠️ 写しを集め直すのは「一度も無い／10分より古い」ときだけ（lookupNames の注）。
    //    印の分は stat を打つ＝iCloud には触る。どちらも待たずに締め切りつき。
    if (p === '/api/lookup' && req.method === 'GET') {
      const names = String(url.searchParams.get('names') || '')
        .split('\n').map((x) => x.trim()).filter(Boolean).slice(0, 200);
      if (!names.length) return json(res, 200, { found: {} });
      try {
        // max＝押したとき（名前1つ）だけ多めに返す。古い版が新しい順の12件から漏れると、
        // 画面の近くに書かれた置き場と照らせない
        const max = Math.min(LOOKUP_MAX_OPEN, Math.max(1, Number(url.searchParams.get('max')) || LOOKUP_MAX));
        const r = await within(lookupNames(names, max), 4000, '名前の照合');
        return json(res, 200, r);
      } catch (e) {
        // 照らし合わせられなかった回は「見つからない」と同じ。字はそのまま出る
        return json(res, 200, { found: {}, stale: true });
      }
    }

    // 「送ったファイル」の枠から繋ぎ直したパス → 置き場の中の場所
    if (p === '/api/resolve' && req.method === 'GET') {
      const paths = String(url.searchParams.get('paths') || '')
        .split('\n').map((x) => x.trim()).filter(Boolean).slice(0, RESOLVE_MAX);
      if (!paths.length) return json(res, 200, { found: {} });
      try {
        return json(res, 200, await within(resolvePaths(paths), 4000, 'パスの照合'));
      } catch (e) {
        return json(res, 200, { found: {}, stale: true });
      }
    }

    // 添えたファイル（画像・PDF・Numbers など何でも）を Mac に置く。Claude Code はファイルそのものを受け取れないが、
    // 「ファイルの場所」を渡せば読める。置いた場所を返して、入力欄に差し込む。
    // ⚠️ 中身は base64（元の約1.34倍）で届く。読み取りの上限はそのぶん多く要る
    if (p === '/api/upload' && req.method === 'POST') {
      const body = await readBody(req, 32 * 1024 * 1024);
      const data = String(body.data || '');
      const buf = Buffer.from(data, 'base64');
      if (!buf.length) return json(res, 400, { error: 'empty' });
      if (buf.length > MAX_UPLOAD) return json(res, 413, { error: '20MBまでです' });

      // 画像と PDF は中身（マジックバイト）で拡張子を決める（iPhone が名前と違う形式で渡すことがある）。
      // それ以外（.numbers・.xlsx・.zip・.txt …）は何でも受け取り、名前の拡張子をそのまま使う
      // （2026-11-08 本人「全てのファイルに対応させて」）。名前も残す＝Claude が何のファイルか分かる
      const name = uploadName(body.name);
      const ext = sniffUpload(buf) || name.ext || 'bin';

      fs.mkdirSync(UPLOAD_DIR, { recursive: true, mode: 0o700 });
      pruneUploads();
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14); // YYYYMMDDhhmmss
      const file = path.join(UPLOAD_DIR,
        `${stamp}-${crypto.randomBytes(3).toString('hex')}${name.base ? '-' + name.base : ''}.${ext}`);
      fs.writeFileSync(file, buf, { mode: 0o600 });
      return json(res, 200, { path: file, bytes: buf.length });
    }

    // ------------------------------------------------ Mac の幕（つみきロック）
    //
    //   GET  /api/lock            … 幕の状態（掛かっているか・合言葉/パスキーの有無）
    //   GET  /api/lock/challenge  … Face ID の問い（purpose＝register/unlock/pin/add）
    //   POST /api/lock/on         … 掛ける（本人確認なし＝すぐ閉められることを優先）
    //   POST /api/lock/off        … 外す（一押し。2026-10-13 本人の選択で Face ID をやめた：iOS の
    //                                パスキーは毎回「サインイン」のシートを1枚はさみ、Web から消せない。
    //                                守りは iPhone のロックとつみきリモートの合言葉）
    //   POST /api/lock/passkey    … この iPhone を登録（2台目からは登録済みの Face ID が要る）
    //   POST /api/lock/pin        … Mac で打つ合言葉を決める（決め直しは Face ID が要る）
    // ⚠️ 最初の1回（パスキー0件）だけは Face ID なしで通す。条件は「幕が外れている」こと。
    //    ただし iPhone の解除が一押しになったので、合言葉（?t=）を持つ人なら誰でも満たせる＝飾りに近い。
    //    守りは合言葉そのもの（README）。
    if (p === '/api/lock' && req.method === 'GET') {
      return json(res, 200, Object.assign({ secure: !!LOCK.rpOf(req) }, await LOCK.refresh()));
    }
    if (p === '/api/lock/challenge' && req.method === 'GET') {
      const o = LOCK.options(req, url.searchParams.get('purpose') || '');
      return json(res, o.error ? 400 : 200, o);
    }
    if (p === '/api/lock/on' && req.method === 'POST') {
      const r = await LOCK.lockCall('POST', '/lock', { by: 'iPhone' });
      console.log(`lock on ${r.ok ? 'ok' : r.code}`);
      await LOCK.refresh();
      return json(res, r.ok ? 200 : (r.code || 503), r.ok ? r.data : { error: r.data.error || '掛けられません' });
    }
    if (p === '/api/lock/off' && req.method === 'POST') {
      const r = await LOCK.lockCall('POST', '/unlock', { by: 'iPhone' });
      console.log(`lock off ${r.ok ? 'ok' : r.code}`);
      await LOCK.refresh();
      return json(res, r.ok ? 200 : (r.code || 503), r.ok ? r.data : { error: r.data.error || '外せません' });
    }
    if ((p === '/api/lock/passkey' || p === '/api/lock/pin') && req.method === 'POST') {
      const body = await readBody(req);
      const isPin = p === '/api/lock/pin';
      if (LOCK.keysBroken()) return json(res, 500, { error: 'passkeys.json が読めません（Mac で直してください）' });
      if (LOCK.loadKeys().length > 0) {
        const v = LOCK.verify(req, body.assertion, isPin ? 'pin' : 'add');
        if (v.error) return json(res, 403, v);
      } else {
        const st = await LOCK.refresh();
        // 幕のアプリが返事をしないとき（app:false）も通さない
        if (!st.app || st.locked) return json(res, 409, { error: '幕が外れているときだけ、最初の登録ができます' });
      }
      if (isPin) {
        const r = await LOCK.lockCall('POST', '/pin', { pin: String(body.pin || '') });
        console.log(`lock pin ${r.ok ? '決めた' : r.code}`);   // 合言葉そのものはログに残さない
        await LOCK.refresh();
        return json(res, r.ok ? 200 : (r.code || 503), r.ok ? r.data : { error: r.data.error || '決められません' });
      }
      const g = LOCK.register(req, body.credential || {}, body.name);
      console.log(`lock passkey ${g.error ? '断った（' + g.error + '）' : '登録 ' + g.count + ' 件'}`);
      await LOCK.refresh();
      return json(res, g.error ? 400 : 200, g);
    }

    // Mac の内蔵カメラで1枚撮る（cameraShoot の注）
    if (p === '/api/camera' && req.method === 'POST') {
      try {
        const body = await readBody(req).catch(() => ({}));
        const r = await cameraShoot(body && body.shape);
        return json(res, 200, {
          img: 'data:image/jpeg;base64,' + r.img.toString('base64'),
          name: r.name, saved: r.saved ? CAMERA_DIR_NAME + '/' + r.name : '',
          // 置き場（PREVIEW_ROOT）からの相対＝画面のプレビュー（openPreview）とファイル App（openInFiles）に渡す
          rel: r.saved ? PREVIEW_OUT_NAME + '/' + CAMERA_DIR_NAME + '/' + r.name : '',
          dark: r.dark,
        });
      } catch (e) {
        // 番号の付いた失敗（400・429・503）は文言をそのまま。ほか（書けない等）はパスを出さない
        if (!e.code || typeof e.code !== 'number') console.error('camera', e);
        return json(res, typeof e.code === 'number' ? e.code : 500,
          { error: typeof e.code === 'number' ? String(e.message || e) : '撮れませんでした（Mac 側の置き場に書けません）' });
      }
    }

    // Mac の画面をいちばん暗くする（明るさ0）。出先で消し忘れに気づいたとき用。
    // pmset displaysleepnow は使わない＝画面が眠ると即ロックされる（2026-12-27 本人の指定でロックなしに）。
    // 道の名前は、開きっぱなしの古い画面からも効くように前のまま
    if (p === '/api/displaysleep' && req.method === 'POST') {
      const run = (cmd, args) => new Promise((resolve) => {
        execFile(cmd, args, { timeout: 5000 }, (err, out, errOut) => resolve({ err, out: String(out), errOut: String(errOut) }));
      });
      const r = await run('/usr/bin/python3', [path.join(__dirname, 'bin', 'dim.py')]);
      const partial = !!r.err && r.err.code === 2;
      if (r.err) console.error('dim', r.err.code, r.errOut.trim());
      if (r.err && !partial) return json(res, 500, { error: '明るさを変えられませんでした' });
      // 画面を起こし続ける役（いまは Amphetamine）がいないと、しばらくして画面が眠り、ロックされる。
      // 確かめられなかったときは willLock を立てない（嘘の警告を出さない）
      const a = await run('/usr/bin/pmset', ['-g', 'assertions']);
      const m = /^\s*PreventUserIdleDisplaySleep\s+(\d+)/m.exec(a.out);
      return json(res, 200, { ok: true, partial, willLock: !!m && m[1] === '0' });
    }

    // 終わらせる（tmux ごと消す）。作業場所の後始末はこれ1つだけにする。
    // 一時は「片付ける＝隠すだけ」も持っていたが、隠したものが work1〜9 の名前を
    // 占有し続けて満席になった（2026-08-12 実発生）。閉じる＝消す、で単純化する。
    if (p === '/api/kill' && req.method === 'POST') {
      const body = await readBody(req);
      const name = String(body.name || '');
      if (!NAME_RE.test(name)) return json(res, 400, { error: 'bad name' });
      // 席の名前は使い回される。押した人が見ていた席（作成時刻）と、いまの席が違えば消さない。
      // born を送らない古い画面は、これまでどおり名前だけで通す
      const born = Number(body.born) || 0;
      if (born) {
        const now = await seatBorn(name);
        if (now && now !== born) return json(res, 409, { error: '同じ名前の新しい席に替わっています' });
      }
      const hard = await stopClaudeHard(name);   // Claude の一覧にチャットを残す
      const r = await closeSeatAfterStop(name, hard);
      if (!r.ok) return json(res, 500, { error: (hard.n ? 'Claude は止まりましたが席は閉じられませんでした: ' : '') + r.err.slice(0, 200) });
      sized.delete(name);   // 同じ名前で作り直したとき、寸法を指定し直せるように
      forgetSeat(name);
      resizedAt.delete(name);
      prev.delete(name);    // 前の住人の画面を、新しい席の「動いた／動いていない」に持ち越さない
      console.log(`kill ${name}`);
      return json(res, 200, { ok: true, warn: hard.warn });
    }

    // まとめて終わらせる。**残すのは3つ＝作業中と中断（hold の印）と保護（鍵の印）**。
    // 名前は画面から受け取るが、消す直前にもう一度いまの状態を見て、作業中に
    // なっていたもの・中断の印が付いたものは残す（押してからここに届くまでの
    // 数秒で動き出すことも、別の端末で hold されることもある）。何を残したかは返す。
    // ⚠️ 名前だけを信じて消さない。画面は「消していい」と思って送っているので、
    //    最後の関門はここにしか無い。
    if (p === '/api/killmany' && req.method === 'POST') {
      const body = await readBody(req);
      const names = (Array.isArray(body.names) ? body.names : [])
        .map(String).filter((n) => NAME_RE.test(n));
      if (!names.length) return json(res, 400, { error: 'bad names' });

      // 確認の紙に出ていた席の作成時刻（/api/kill の born と同じ考え）。送らない古い画面は名前だけで通す
      const borns = body.borns && typeof body.borns === 'object' ? body.borns : {};
      const killed = [];
      const skipped = [];
      let warned = 0;
      for (const name of names) {
        const text = await captureScreen(name);
        if (text === null) { skipped.push({ name, why: 'ありません' }); continue; }
        // 札は写し（pausedSeat）ではなく**席そのもの**に聞く。写しは最大1.5秒
        // 古く、別の端末で今しがた hold された席を取りこぼす。戻せない道なので、
        // ここだけは1席1回の tmux を余分に払う
        if (await isHeld(name)) { skipped.push({ name, why: '中断' }); continue; }
        if (await isKept(name)) { skipped.push({ name, why: '保護' }); continue; }
        const st = judge(name, text).status;
        if (st === 'busy') { skipped.push({ name, why: '作業中' }); continue; }
        if (st === 'paused') { skipped.push({ name, why: '中断' }); continue; }
        const born = Number(borns[name]) || 0;
        if (born) {
          const now = await seatBorn(name);
          if (now && now !== born) { skipped.push({ name, why: '新しい席' }); continue; }
        }
        const hard = await stopClaudeHard(name);   // Claude の一覧にチャットを残す
        const r = await closeSeatAfterStop(name, hard);
        if (r.ok) {
          if (hard.warn) warned++;
          killed.push(name); sized.delete(name); resizedAt.delete(name); prev.delete(name); forgetSeat(name);
          console.log(`kill ${name} (まとめて)`);
        }
        else skipped.push({ name, why: hard.n ? '席が残った（Claude は停止済み）' : '失敗' });
      }
      return json(res, 200, { ok: true, killed, skipped, warned });
    }

    return json(res, 404, { error: 'not found' });
  } catch (e) {
    // 大きすぎて読むのをやめたときは、日本語の理由を返す（電波のせいに見せない）。
    // 返事を書き終えてから残りの受信を切る（先に切ると返事が届かない）
    if (e && e.tooLarge) {
      res.on('finish', () => { try { req.destroy(); } catch (e2) {} });
      // 64KB の口で「上限 0.1MB」と出ると、実際より大きい数字を言うことになる。
      // 1MB 未満は KB で言う
      const lim = e.limit >= 1024 * 1024
        ? Math.round((e.limit / (1024 * 1024)) * 10) / 10 + 'MB'
        : Math.round(e.limit / 1024) + 'KB';
      return json(res, 413, { error: `大きすぎます（上限 ${lim}）。分けて送ってください` });
    }
    return json(res, 500, { error: String(e && e.message || e) });
  }
});

// 出先では Mac に手が届かない＝落ちたら復旧できない（LaunchAgent が起こし直しても、
// 起動ごとの通し番号が変わるので、開いている端末は全部「新しい版」で読み込み直す）。
// 想定していない失敗は、落とさずにログへ残して動き続ける
process.on('uncaughtException', (e) => {
  console.log('!! 例外: ' + String((e && e.stack) || e).slice(0, 500));
});
process.on('unhandledRejection', (e) => {
  console.log('!! 未処理の失敗: ' + String((e && e.stack) || e).slice(0, 500));
});

// ポートを取れなかったら（使用中・アドレスが無い・権限が無い）、黙って居座らず exit(1) する
// （launchd が KeepAlive で立て直せる）。listen 以外の失敗は上の「落とさず続ける」方針のまま
server.on('error', (e) => {
  if (e && (e.code === 'EADDRINUSE' || e.syscall === 'listen')) {
    console.log(`!! ポート ${PORT} を取れないため終了します (${e.code})`);
    process.exit(1);
  }
  console.log('!! server error: ' + String((e && e.stack) || e).slice(0, 500));
});

server.listen(PORT, HOST, () => {
  // 合言葉はログに残さない（server.log は端末の履歴やバックアップに写る）。URLは伏せる。QR は bin/qr.sh
  console.log(`つみきリモート: http://${HOST}:${PORT}/?t=…`);
  console.log(`tmux: ${TMUX}`);
  fixEmojiWidths();   // いま動いている席にも効かせる（tmux がまだ無ければ何もしない）
  sweepPasteBufs();   // 前のサーバーが送信の途中で落ちて残した貼り付けの置き場を片付ける
});

// 貼り付けの置き場は送信ごとに pid 入りの名前なので、途中で落ちると上書きされずに残る。
// 起動時に、自分以外の pid の tsumiki-remote-* だけを消す（ほかの名前のバッファには触らない）
async function sweepPasteBufs() {
  const r = await tmux(['list-buffers', '-F', '#{buffer_name}']);
  if (!r.ok) return;
  const mine = 'tsumiki-remote-' + process.pid + '-';
  for (const n of String(r.out || '').split('\n')) {
    if (/^tsumiki-remote(-\d+-\d+)?$/.test(n) && !n.startsWith(mine)) await tmux(['delete-buffer', '-b', n]);
  }
}
