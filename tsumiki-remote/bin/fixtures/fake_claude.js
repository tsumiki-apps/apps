// 架空の `claude auth login`。出す文字は 2.1.356 の実物と同じ形、URLの中身は架空。
// good で始まるコードだけ通す。FAKE=silent（黙る）/ hang（返事をしない）/ die（すぐ落ちる）
const mode = process.env.FAKE || '';
if (mode === 'die') process.exit(3);
if (mode !== 'silent') {
  const u = 'https://claude.ai/oauth/authorize?z-' + (process.pid + 'x'.repeat(43)).slice(0, 43);
  process.stdout.write('Opening browser to sign in…\n');
  // わざと2回に割る（途中で切れたURLを渡さないかを見る）
  const s = "If the browser didn't open, visit:\n\x1b]8;;" + u + '\x07' + u + '\x1b]8;;\x07\nPaste code here if prompted > ';
  process.stdout.write(s.slice(0, 150));
  setTimeout(() => process.stdout.write(s.slice(150)), 150);
}
process.stdin.setEncoding('utf8').on('data', (d) => {
  if (mode === 'hang') return;
  setTimeout(() => {
    if (/^good/.test(d)) { console.log('Login successful.'); process.exit(0); }
    console.error("Couldn't log in: That code wasn't accepted.");
    process.exit(1);
  }, Number(process.env.FAKE_MS || 200));
});
setTimeout(() => {}, 1e9);
