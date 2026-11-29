# tn.css と tn.js（正本）

> `~/制作物/CLAUDE.md`（B層）から 2026-09-29 に移した本文。B層には要約だけを残した。

## JSを書かずに済ませる部品（tn.css）と、動きの下ごしらえ（tn.js）
- 選択カード・チェック・つまみ・アコーディオン・ダイアログ・明細・メーター・進捗・チップ・タブ・表・押せる行は
  **`tn.css` に用意してある**。クラスは全部 `tn-` 始まりで、既存アプリのCSSとぶつからない。
  色は `--card/--ink/--sub/--line/--accent/--radius` をそのまま使う（無いアプリでも既定値で動く）。
- 注入は `python3 inject_tn.py <HTML>`（何度でも実行可・古い版は自動で最新に置換）。
  **`tn.css` と `tn.js` を1つのマーカーで一緒に入れる。** 確認 `--check`／取り外し `--remove`。
  見本は `_tn_見本.html`（このページ自体が注入の動作確認）。
- **`tn.js` は CSS で書けない2つだけを持つ**（ぶら下がる名前は `window.TN` の1つ）。
  - `TN.rnd(i,k)` … **決定論の擬似乱数。デモ・架空データで `Math.random()` を使わない**
    （`~/制作物` 直下の HTML 52本がまだ使っている・2026-09-11 実測）。
    リロードのたびに形が変わると、お返事カードもIG投稿も毎回ちがう絵になり、
    「前と同じか」の見比べもできない。`rndIn/pick/shuffle` も同じ理屈で決定論。
  - `TN.reveal(id, fn)` … 見えたら再生・押したらもう一度。**再生前にタイマーを全部消す**
    ので、連打しても積み上がらない（5回押しても走っているのは1本・実測）。
    **画面に寸法が無いところ（Claude のブラウザペインは 0×0・スクショ用ヘッドレス・
    PDF書き出し・`display:none` の iframe）では IntersectionObserver が永久に発火しない。**
    そのまま焼くと図が白いままになるので、寸法が無いときだけ 1.2 秒後に描く保険が入っている。
- 出どころは lieflat-charts の**考え方だけ**（あちらは非商用ライセンスなのでコードは写していない）。
  `rnd` の式は本家をそのまま使うと k=0 で等差の直線になるため、別のかき混ぜに替えてある。
  調査 → `~/Library/Mobile Documents/com~apple~CloudDocs/Kodai/00_Tsumiki/17_調べもの・道具/道具としらべ/lieflat-charts_調査と採用可否_2026-09-08.md`
- **戻るボタンと違い、外部配布(`~/tsumiki-tools`)に入れてもよい**（見た目だけで屋号も戻る導線も含まない）。
- 「どれか1つ選ぶ」を作るとき `classList.toggle('on')` を手書きしない → `.tn-choice` + `:has(:checked)`。
- 出どころは sashimi UI(MIT)の手法を書き直したもの。調査の記録は
  `~/Library/Mobile Documents/com~apple~CloudDocs/Kodai/00_Tsumiki/17_調べもの・道具/道具としらべ/sashimi-ui調査_2026-09-08.html`。
- 必要ブラウザ: `:has()` Safari 15.4+ / `color-mix()` Safari 16.2+（未裏取り）。実機iPhoneでは未検証。

## 小さな動き（2026-11-29 追加・見本は `_tn_見本.html`「小さな動き」）
動画「アプリの小さな動き16選」から13個を採用（07 送信・09 トースト・14 引っぱって更新は見送り・08 は `.tn-skel` のまま）。
- CSSだけ：`.tn-press`（押すと沈む）／`.tn-switch` は押している間つまみが伸びる／`.tn-ring` は `style="--p:40"`、終わったら `.tn-done` で ✓ に変わる（`.tn-spin` も同じ）／`.tn-count` は数字の丸（`hidden` を外すと弾んで出る）／`.tn-float` は `placeholder=" "` の入力欄＋後ろに `<label>`／`.tn-sheet` は開くと狭い画面では下から、広い画面ではふわっと出る。
- JSあり：`TN.play(el,'tn-shake'|'tn-pop'|'tn-wiggle')` で一回きりの動きを鳴らし直す（終わったら自分でクラスを外す。`tn-pop` の点が残っている間は外さない）／`TN.stagger(list, fn, 120)` で順にずらす（前の予約は消す）／`TN.closeSheet(dlg)` で下げてから閉じる／`.tn-ripple` は付けるだけ（押した位置は自動で渡る）／`TN.swipe(id, fn, {label})` ですべらせて確定（Enter でも確定・`reset()` で戻す）。
- 動きを減らす設定：動きは一瞬で終わるが ✓ やバッジは見える。`stagger` はずらさず一度に、`closeSheet` はすぐ閉じる。
- 実測（ヘッドレスChrome・29項目）と8幅のはみ出し0は確認済み。**実機iPhoneの指の操作（とくに swipe）は未検証**。
- 注意（反証役の指摘・2026-11-30）：
  - `.tn-float` の入力欄には本物の placeholder を書かない（`placeholder=" "` 固定。書くとラベルと重なる）。
  - `tn-shake`/`tn-pop`/`tn-wiggle` は動いている間 `transform` を上書きする。もとから `transform` で位置を決めている要素（`tn-toast` など）には付けず、中の子に付ける。
  - `.tn-ripple` は `overflow:hidden` なので、`tn-count` や `tn-pop` の点を同じ要素に付けると切れる。
  - `.tn-ring` の `--p` は短い名前なので、アプリ側で `--p` を別の意味に使っていないか確かめる。読み上げ用に `role="progressbar" aria-valuenow` はアプリ側で付ける。
  - `TN.swipe` は要素の中身を作り直す（もとの子要素は消える）。取り消し（iOS の画面端スワイプなど）では確定しない。Enter・Space・VoiceOver のダブルタップで確定できる。
  - 既存アプリへの影響：注入し直すと `tn-switch` のつまみがばねで動き、`tn-sheet` が開くとき動く。`tn-spin` の大きさは変えていない。
