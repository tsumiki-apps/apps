'use strict';
//
// Claude にログインし直す道（席を使わない）。
//
// なぜ作ったか（2026-12-23）:
//   それまでは席に `/login` を打ち、**人が見るための画面の文字**を読んで進めていた。
//   Claude Code の文言や折り返しが少し変わるたびに別の所で止まった
//   （10/2・10/28・11/24 に2回・12/23）。公式の `claude auth login` は
//   ふつうの文字だけで話し、URLは1行・成否は終了コードで分かるので、そちらに乗せる。
//
// ⚠️ コードは画面にもログにも出さない。子プロセスの標準入力に1回渡すだけ。
// ⚠️ 失敗しても、生きているログインは残る（隔離した置き場のダミーの鍵で実測・2.1.356）。
//    通行証が切れていて更新も断られる鍵は、claude 自身が空に片付ける＝もう使えない鍵なので失う物は無い。
//

const { spawn } = require('child_process');

const URL_RE = /https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9_./-]*oauth\/authorize\?[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/;
// ホストは Claude のものだけ（ほかの行き先のリンクは渡さない）
const HOST_RE = /^https:\/\/(?:[a-z0-9-]+\.)*(?:claude\.com|claude\.ai|anthropic\.com)\//;
// コードは「英数字#英数字」の1語。前後に余計な字や改行が付いてコピーされても拾う
const CODE_RE = /(?:^|\s)([A-Za-z0-9_\-.~]{16,}#[A-Za-z0-9_\-.~]{16,})(?=\s|$)/;

// 色やリンクの制御の字を落とす。リンク（OSC 8）は中に同じURLを持つので丸ごと消す
function plain(s) {
  return String(s || '')
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '');
}
// 行の途中までしか届いていないURLを渡さないよう、後ろに改行が来てから拾う
function findUrl(out) {
  const m = plain(out).match(new RegExp(URL_RE.source + '(?=\\s)'));
  return m && HOST_RE.test(m[0]) ? m[0] : null;
}
function findCode(text) {
  const m = String(text || '').match(CODE_RE);
  return m ? m[1] : null;
}

function createRelogin(opt) {
  const o = Object.assign({ args: ['auth', 'login', '--claudeai'], urlMs: 20e3, codeMs: 60e3, holdMs: 30 * 60e3,
    onDone() {}, log() {},
    saved: async () => false }, opt);   // 送ったあと、鍵が実際に新しくなったか（成否が読めないときの確かめ）
  let cur = null;     // いま動いている1本
  let seq = 0;
  // state: idle / starting / url / checking / done / error
  // rev は増える一方（Mac 側が再起動しても戻らないよう時刻から始める）。画面は古い rev の返事を捨てる
  let view = { id: 0, rev: Date.now(), state: 'idle', url: null, note: '' };

  function set(p) { view = Object.assign({}, view, p, { rev: Math.max(Date.now(), view.rev + 1) }); }
  function hold(run) {
    clearTimeout(run.timer);
    run.timer = setTimeout(() => fail(run, '時間が経ちました'), o.holdMs);
  }
  function finish() {
    set({ state: 'done', url: null, note: '' });
    o.log('relogin 通った');
    o.onDone();
  }
  // コードを送ったあとにうまくいかなかった。先に「実は通っていないか」を見てから言う
  async function sentFail(run, next) {
    stop(run);
    let ok = false;
    try { ok = await o.saved(); } catch (e) { /* 分からなければ通っていない扱い */ }
    if (cur || view.id !== run.id || view.state !== 'checking') return;   // 待つあいだにやり直した
    if (ok) finish(); else next();
  }
  function stop(run) {
    clearTimeout(run.timer);
    run.over = true;
    if (cur === run) cur = null;
    try { run.child.kill(); } catch (e) { /* もう居ない */ }
  }
  function fail(run, note) {
    stop(run);
    set({ state: 'error', url: null, note });
    o.log('relogin 失敗：' + note);
  }

  function launch(note) {
    const run = { id: 0, over: false, out: '', err: '', timer: null, sent: false, child: null };
    run.id = ++seq;
    set({ id: run.id, state: 'starting', url: null, note: note || '' });
    // 親（席やこの会話）の印を引き継ぐと別の認証の道に入るので落とす
    const env = Object.assign({}, process.env, o.env, { BROWSER: '/usr/bin/true' });   // Mac のブラウザは開かない
    for (const k of Object.keys(env)) {
      if (/^(CLAUDECODE|CLAUDE_CODE_|ANTHROPIC_)/.test(k)) delete env[k];
    }
    const bin = typeof o.bin === 'function' ? o.bin() : o.bin;
    try { run.child = spawn(bin, o.args, { env, cwd: o.cwd, stdio: ['pipe', 'pipe', 'pipe'] }); }
    catch (e) { set({ state: 'error', note: 'claude を動かせません' }); return; }
    cur = run;
    run.timer = setTimeout(() => fail(run, 'URLが出ませんでした'), o.urlMs);
    const eat = (d) => {
      if (run.over) return;
      run.out = (run.out + d).slice(-20000);
      if (view.state !== 'starting') return;
      const url = findUrl(run.out);
      if (!url) return;
      hold(run);
      set({ state: 'url', url });
      o.log('relogin URLを用意した');
    };
    run.child.stdout.setEncoding('utf8').on('data', eat);
    run.child.stderr.setEncoding('utf8').on('data', (d) => { run.err = (run.err + d).slice(-2000); eat(d); });
    run.child.stdin.on('error', () => {});   // 先に終わっていても落ちない
    run.child.on('error', () => { if (!run.over) fail(run, 'claude を動かせません'); });
    run.child.on('close', (code) => {
      if (run.over) return;
      if (code === 0) {
        stop(run);
        finish();
        return;
      }
      if (run.sent) {
        // コードが通らなかった。コードは1回きりなので、新しいURLをすぐ用意して続けられるようにする
        const why = /code/i.test(run.err) ? 'コードが通りませんでした' : 'ログインできませんでした';
        sentFail(run, () => {
          o.log('relogin ' + why + '（終了 ' + code + '）→ 新しいURLを用意');
          launch(why);
        });
        return;
      }
      fail(run, 'ログインを始められませんでした');
    });
  }

  return {
    // 途中なら同じものを返す＝アプリが読み込み直されても、同じURLの続きから進める
    // 続きから開くたびに30分を数え直す（戻った直後に切れない）
    start() { if (!cur && view.state !== 'checking') launch(''); else if (view.state === 'url') hold(cur); return view; },
    restart() { if (cur) stop(cur); launch(''); return view; },
    submit(text) {
      if (view.state === 'checking') return { ok: true };           // 二度押し
      if (!cur || view.state !== 'url') return { ok: false, error: '1 からやり直してください' };
      const code = findCode(text);
      if (!code) return { ok: false, error: 'コードではないようです' };
      const run = cur;
      run.sent = true;
      clearTimeout(run.timer);
      run.err = '';
      run.timer = setTimeout(() => sentFail(run, () => {
        set({ state: 'error', url: null, note: '返事がありませんでした' });
        o.log('relogin 返事がなかった');
      }), o.codeMs);
      set({ state: 'checking', note: '' });
      run.child.stdin.write(code + '\n');
      return { ok: true };
    },
    cancel() { if (cur) stop(cur); set({ state: 'idle', url: null, note: '' }); },
    view() { return view; },
  };
}

module.exports = { createRelogin, findUrl, findCode, plain };
