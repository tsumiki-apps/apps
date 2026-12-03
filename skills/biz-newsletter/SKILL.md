---
name: biz-newsletter
description: 本人が毎週作る仕事の法人向けニュースレター（Biz News Letter・縦長1枚の Keynote）を、Bizweb の週のフォルダに入れた PDF などの素材から組むスキル。`/biz-newsletter ＃011` のように週を添えて呼ばれる。「Biz News Letter を作って」「Bizweb に情報を入れた」「今週の Biz ニュースレター」「BizNewsletter の続き」と言われたときにも使う。Kawasaki News Letter（kawasaki-newsletter）とは別物。
---

# Biz News Letter（週の素材 → Keynote）

#010（2026-12-03）で本人と決めた作り方。見た目は Kawasaki News Letter と同じ型（モック案1）で、色は「白とグレー＋各ブロック上端の細い色帯」（色の案2）。
⚠️ このファイルの控えは公開リポジトリ（`~/制作物/skills/`）に入る＝**同僚の名前・本人の氏名・社内の数字や中身を書かない**。中身の見本は iCloud の `_道具/見本_010/` にだけある。

## 0. 置き場（iCloud）
- 親：`~/Library/Mobile Documents/com~apple~CloudDocs/Kodai/02_Apple/Training ISE/Bizweb/`
- 週のフォルダ：`FY2027Q<四半期>W<週>_<MMDD>-<MMDD>`（例 `FY2027Q1W10_1129-1205`）。2026-12-03 に Q1W10〜Q4W13 を作った（FY27＝2026/9/27 始まり・日曜始まり・各四半期13週）。号数＝`#` ＋会計週の通し番号3桁（Q1W10＝#010、Q2W1＝#014）
- 週の中：本人が素材（PDF など）を直接入れる／`01_レビュー/`＝見せた版（`_v1`・`_v2`…）／`02_完成品/`＝決まった版（`.key` と見本 `.png`）
- 道具：親の `_道具/`
  - `build.py <作業フォルダ>` … 作業フォルダの `content.py`・`img/`・`icon/` から pptx を組み、`~/Pictures/biznl/BizNewsLetter_<号>.pptx` に出す（高さは中身から自動）
  - `conv.applescript <pptx> <key> <書き出しフォルダ>` … Keynote で開いて「警告」を閉じ、.key に保存して PNG に書き出す
  - `sym.swift`（SF Symbols → 色つき PNG：`sym <名前> <hex> <out.png>`）・`pdf2txt.swift`（PDF の文字を抜く）
  - `見本_010/` … #010 の `content.py`（中身の書き方の見本）と写真・アイコン

## 1. 呼ばれたら
1. 週を決める（`#011`・`Q1W11`・日付のどれでも。無ければ今日を含む週）。iCloud の `ls`/`find` には `timeout 20`、dataless は `brctl download` してから scratchpad に複製して読む
2. 作業フォルダを scratchpad に作る：`venv`（`python3 -m venv venv && venv/bin/pip install python-pptx pillow lxml`）、`_道具/` の swift を `swiftc` でビルド、`見本_010/content.py` を写して中身を書き換える
3. 素材の PDF を `pdf2txt.swift` で全部読む。中身は Newsletter より**細かく、しっかり入れる**（本人の指定）
4. `content.py` を書く（形は見本どおり）
   - `NO`（`#011`）・`FW`（`FY2027Q1W11`）
   - `TOP`＝注目ポイント1件（いちばん大事な話・数字タイル5つ・箇条3つ・使える資料）
   - `GRID`＝2列のブロック。`label` は「知っておきたいこと」「成功事例」など、`cat` は右上のひとこと。事例は `nums`（数字タイル3つ）、それ以外は `lead`＋`pts`＋`res`
   - `PLAN`＝今後の予定・新着（日付の新しい順。未来の日付は赤 `<r>` ＋見出しに「（予定）」）
   - 書き方：`<r>…</r>`＝赤字（日付・期限・大事な数字）、`<b>…</b>`＝太字ラベル、`LS`＝その位置で改行。英字とかなの間に空白を入れない
5. 写真＝Newsroom の公式写真（`apple.com/newsroom/rss-feed.rss` → 記事の `*_big.jpg.large_2x.jpg`）を `img/` に。合う製品写真が無い話はストアやチームの写真で代える。アイコン＝SF Symbols を色帯と同じ色で `icon/` に
6. `build.py` → `conv.applescript` → 書き出した PNG を縦に分けて全部目で見る（タイルの数字が2行に折れていないか・アイコンの重なり・語や製品名の途中の折り返し・1字だけの行）。直すところは `LS` や言い回しで
7. 日本語は**反証役（hansho-yaku）に見せてから出す**（#010 で本人が依頼。意味のずれ・数字の「約」・比べる相手の抜けなどが見つかった）
8. `01_レビュー/` に `_v1` で置き、`tsumiki_out.py` の置き場にも置いて SendUserFile。本人が「完成」と言ったら `02_完成品/` へ

## 2. 見た目（build.py に入っている）
- 横1200・縦は中身しだい。書体は SFHelloJP／SFHello だけ（見出し 36pt Medium・本文 18pt Regular・ラベル 12pt Semibold・題字 SFHello-Bold 84pt）
- ヘッダー：淡いグレーのグラデーション、左上 `#号数`、右上 `FY…W…`、題字「💼 Biz News Letter」
- ブロック：上端 8px の色帯・頭（アイコン＋ラベル／右に分類＋黒い下線）・背景は F5F5F7 と ECECEF を交互・予定は E3E3E7。色帯は濃い黒・金・緑・青・紫・橙・青緑などから件数ぶん
- 写真は角丸12＋控えめな影を Pillow で焼く。赤は E61900

## 3. 落とし穴
- Keynote は `~/Pictures` の下のファイルを開く（scratchpad のファイルを開くと固まる。固まったら終了→起動し直し→「開く」画面を Esc）
- python-pptx は高さ56インチ超えを拒む → `sldSz` の `cy` を直接書く（build.py 済み）
- zsh で変数を分けるときは `${=x}`
- 書体は latin と `a:ea` の両方に PostScript 名（`SFHelloJP-Medium` など）を入れると Keynote でもそのまま残る

## 4. 報告
A層 §1 のとおり。「送った資料：名前.拡張子」を1行目近くに。
