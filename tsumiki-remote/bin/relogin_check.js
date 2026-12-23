#!/usr/bin/env node
'use strict';
// ログインし直す道（lib/relogin.js）の通し確認。
//   node bin/relogin_check.js          架空の claude で全部の場面（本物に触らない）
//   node bin/relogin_check.js --real   本物の claude を隔離した置き場で動かし、URLが拾えるかと
//                                      間違ったコードのあと新しいURLが出るかまで見る
const fs = require('fs'); const os = require('os'); const path = require('path');
const { createRelogin, findUrl, findCode } = require('../lib/relogin');
let ng = 0;
const check = (n, got, want) => { const ok = got === want; if (!ok) ng++;
  console.log(`  ${ok ? '✓' : '✗'} ${n}${ok ? '' : `（${got} / 期待 ${want}）`}`); };
const until = async (r, f, ms = 15000) => { const t = Date.now();
  while (!f(r.view()) && Date.now() - t < ms) await new Promise((z) => setTimeout(z, 25)); return r.view(); };
const GOOD = 'good' + 'a'.repeat(30) + '#' + 'b'.repeat(30);
const BAD = 'bad' + 'a'.repeat(30) + '#' + 'b'.repeat(30);
const logs = [];
const fake = (env, o) => createRelogin(Object.assign({ bin: process.execPath,
  args: [path.join(__dirname, 'fixtures', 'fake_claude.js')], env, log: (s) => logs.push(s) }, o));

async function pretend() {
  check('途中までのURLは渡さない', findUrl('visit:\nhttps://claude.ai/oauth/authorize?z-abc'), null);
  check('よそのホストは渡さない', findUrl('https://evil.example/oauth/authorize?z-abc\n'), null);
  check('長い形のURLも拾う', !!findUrl('https://claude.com/cai/oauth/authorize?code=true&state=x\n'), true);
  check('前後の空白・改行つきのコード', findCode('\n ' + GOOD + ' \n'), GOOD);
  check('合言葉のような字は送らない', findCode('himitsu-no-kotoba'), null);
  await Promise.all([
    (async () => {
      let done = 0; const r = fake({}, { onDone: () => done++ });
      check('URLの前に貼ったら断る', r.submit(GOOD).ok, false);
      r.start(); const v = await until(r, (x) => x.state === 'url');
      check('URLが出る', /z-.{43}$/.test(v.url), true);
      check('もう一度始めても同じURL（続きから）', r.start().url, v.url);
      check('形の違う字は断り、URLは残る', !r.submit('abc').ok && r.view().url === v.url, true);
      r.submit(BAD); check('二度押しでも2回送らない', r.submit(BAD).ok, true);
      const w = await until(r, (x) => x.state === 'url' && x.id !== v.id);
      check('間違いのあと新しいURLが出る', !!w.url && w.url !== v.url, true);
      check('間違いを言葉で言う', /通りませんでした/.test(w.note), true);
      r.submit('  ' + GOOD + '\n'); await until(r, (x) => x.state === 'done');
      check('通ったら done・知らせは1回', r.view().state + done, 'done1');
      r.start(); await until(r, (x) => x.state === 'url');
      check('通ったあとも、また始められる', r.view().state, 'url'); r.cancel();
      check('やめたら idle', r.view().state, 'idle');
    })(),
    (async () => { const r = fake({ FAKE: 'silent' }, { urlMs: 600 }); r.start();
      check('黙ったら error', (await until(r, (x) => x.state === 'error')).state, 'error'); })(),
    (async () => { const r = fake({ FAKE: 'die' }); r.start();
      check('すぐ落ちたら error（繰り返さない）', (await until(r, (x) => x.state === 'error')).id, 1); })(),
    (async () => { const r = fake({ FAKE: 'hang' }, { codeMs: 400 }); r.start();
      await until(r, (x) => x.state === 'url'); r.submit(GOOD);
      check('返事が無ければ error', (await until(r, (x) => x.state === 'error')).state, 'error'); })(),
    (async () => { const r = fake({}, { holdMs: 400 }); r.start();
      check('放っておいたら片付ける', (await until(r, (x) => x.state === 'error')).state, 'error'); })(),
    (async () => { const r = createRelogin({ bin: '/nai/claude' }); r.start();
      check('claude が無くても落ちない', (await until(r, (x) => x.state === 'error')).state, 'error'); })(),
  ]);
  check('コードがログに出ていない', logs.some((s) => /good|bad|#/.test(s)), false);
}
async function real() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relogin-'));
  const r = createRelogin({ bin: process.env.CLAUDE_BIN || '/opt/homebrew/bin/claude', env: { CLAUDE_CONFIG_DIR: dir } });
  r.start(); const v = await until(r, (x) => x.state !== 'starting', 25000);
  check('本物：URLが出る', v.state, 'url');
  if (v.url) { r.submit(BAD); const w = await until(r, (x) => x.id !== v.id && x.state === 'url', 60000);
    check('本物：間違ったコード → 新しいURL', w.state === 'url' && w.url !== v.url, true); }
  r.cancel(); fs.rmSync(dir, { recursive: true, force: true });
}
(async () => {
  await (process.argv.includes('--real') ? real() : pretend());
  console.log(ng ? `\n✗ ${ng}件` : '\n✓ 全部そろっています'); process.exit(ng ? 1 : 0);
})();
