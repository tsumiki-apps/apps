#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""共有フォルダへコピーする前に、個人情報らしい物がないか下見する（tsumiki_work.py --dry が呼ぶ）。

look(パス, 表示名) → ([見つかった物の説明], 見ていない所の説明 or '')
  読める：文字のファイル・HTML・PDF・Word/PowerPoint/Excel・Keynote/Numbers/Pages（フォルダの形も）と、ファイルの名前
  読めない：画像・動画・zip など＝「中を見ていない」。書類に入っている画像の中の文字＝「中の画像は見ていない」。
  ⚠️ 読めなかった物を「問題なし」に見せない。迷ったら「見ていない」と返す（2026-12-23 反証役の指摘）。
⚠️ 目安だけ。敬称のない氏名・店名・私用かどうかは見分けられない。何も出ない＝安全ではない。
見つけた値はそのまま出さない（報告や記録に写らないように、頭の1〜2文字だけ）。
"""
import base64, html, io, os, re, subprocess, unicodedata, zipfile

TEXT = ('.txt', '.md', '.csv', '.tsv', '.html', '.htm', '.json', '.svg', '.xml', '.py', '.js', '.css', '.vcf', '.ics')
OFFICE = ('.docx', '.pptx', '.xlsx')
IWORK = ('.key', '.numbers', '.pages')
IMAGE = ('.png', '.jpg', '.jpeg', '.gif', '.heic', '.tif', '.tiff', '.webp', '.pdf', '.mov', '.mp4', '.m4v')
NONE, PART = '中を見ていない（画像など）', '文字は見た。中の画像は見ていない'
# 宛名ではない「様」。人の名前の終わりと重なる物（金子様・健一様・喜多様）は、まるごと一致したときだけ除く
NOT_NAME = {x + '様' for x in ('皆 各 一 多 異 有 神 王 奥 子 何 左 両 逆 殿 貴 今 外 みな おかげ おつかれ '
                              'ごちそう ごくろう おあいにく あり さかさ おひと').split()}
NOT_END = ('客様', '仕様', '同様', '模様', '文様', '紋様')
NAME = r'[一-龠々ァ-ヶー]{1,8}(?:[ \t]{1,2}[一-龠々ァ-ヶーぁ-ん]{1,6})?|(?<![ぁ-ん一-龠々ァ-ヶー])[ぁ-ん]{2,6}'
FILE_END = r'(?!(?:png|jpe?g|gif|webp|svg|heic|pdf|js|css|json|html?|woff2?|mp4|mov)\b)'
# 長さに上限を付ける（区切りのない長い英数字で、時間が長さの2乗に伸びるのを防ぐ）
RULES = (
    ('メール', 2, re.compile(r'(?<![\w.+-])[\w.+-]{1,64}@(?:[\w-]{1,63}\.){1,5}' + FILE_END + r'[a-z]{2,12}\b', re.A | re.I)),
    ('電話', 2, re.compile(r'(?<![\w.-])(?:\(?0\d{1,3}\)?[-(‐–−]\d{2,4}[-)‐–−]\d{4}|\(0\d{1,4}\) ?\d{1,4}[- ]?\d{4}'
                         r'|\(?0[5789]0\)?[- ]?\d{4}[- ]?\d{4}|\+81[ -]?\d[\d -]{7,12}\d)(?![\w-])', re.A)),
    ('住所', 2, re.compile(r'〒 ?\d{3}-?\d{4}|[一-龠ぁ-んァ-ヶ]{1,8}[市区町村][一-龠ぁ-んァ-ヶ]{1,10} ?\d{1,4}(?:丁目|番|[-‐–−ー]\d)')),
    ('宛名', 1, re.compile(r'(?:' + NAME + r')[ \t]{0,2}様(?![子々式相態])')),
    ('Macの利用者名', 0, re.compile(r'/Users/[\w.-]{1,40}', re.A)),
)


def unsnappy(b):
    """iWork の中身（IWA）の圧縮をほどく"""
    if b[:3] == b'bvx':      # 共同編集の操作の履歴（LZFSE）。書類の文字ではないので読まない
        return b''
    out, i = bytearray(), 0
    while i + 4 <= len(b):
        size = int.from_bytes(b[i + 1:i + 4], 'little')
        s, i, p = b[i + 4:i + 4 + size], i + 4 + size, 0
        while s[p] & 128:      # ほどいた後の長さ（使わない）
            p += 1
        p += 1
        base = len(out)
        while p < len(s):
            t, k = s[p], s[p] & 3
            p += 1
            if k == 0:
                n = t >> 2
                if n >= 60:
                    w = n - 59
                    n = int.from_bytes(s[p:p + w], 'little')
                    p += w
                out += s[p:p + n + 1]
                p += n + 1
                continue
            if k == 1:
                n, off, p = (t >> 2 & 7) + 4, (t >> 5) << 8 | s[p], p + 1
            else:
                w = 2 if k == 2 else 4
                n, off, p = (t >> 2) + 1, int.from_bytes(s[p:p + w], 'little'), p + w
            at = len(out) - off
            if off == 0 or at < base:
                raise ValueError('IWA を読めない')
            for j in range(n):
                out.append(out[at + j])
    return bytes(out)


def iwa_text(z):
    names = [n for n in z.namelist() if n.endswith('.iwa')]
    if not names:
        raise ValueError('読める中身がない')      # 古い形式など
    return '\n'.join(unsnappy(z.read(n)).decode('utf-8', 'ignore') for n in names)


def iwork(path):
    if os.path.isdir(path):
        media = any(n.lower().endswith(IMAGE) for _, _, ns in os.walk(os.path.join(path, 'Data')) for n in ns)
        with zipfile.ZipFile(os.path.join(path, 'Index.zip')) as z:
            return iwa_text(z), media
    with zipfile.ZipFile(path) as z:
        names = z.namelist()
        media = any('Data/' in n and n.lower().endswith(IMAGE) for n in names)
        inner = [n for n in names if n.endswith('Index.zip')]
        if inner:
            with zipfile.ZipFile(io.BytesIO(z.read(inner[0]))) as y:
                return iwa_text(y), media
        return iwa_text(z), media


def office(path):
    out, media = [], False
    with zipfile.ZipFile(path) as z:
        names = z.namelist()
        if not any(n.endswith('.xml') and n.split('/')[0] in ('word', 'ppt', 'xl') for n in names):
            raise ValueError('読める中身がない')
        for n in names:
            media = media or '/media/' in n or '/embeddings/' in n
            if n.endswith(('.xml', '.rels', '.vml')):
                s = z.read(n).decode('utf-8')
                out += re.findall(r'mailto:([^"?]{1,200})', s)
                out.append(re.sub(r'<[^>]+>', '', re.sub(r'</(?:\w+:)?(?:p|si|row)>', '\n', s)))
    return html.unescape('\n'.join(out)), media


def pdf(path):
    r = subprocess.run(['/opt/homebrew/bin/pdftotext', path, '-'], capture_output=True, timeout=30)
    s = r.stdout.decode('utf-8', 'ignore')
    if r.returncode or not s.strip():
        raise ValueError('PDF の文字を読めない')
    q = subprocess.run(['/opt/homebrew/bin/pdfimages', '-list', path], capture_output=True, timeout=30)
    return s, q.returncode != 0 or len(q.stdout.splitlines()) > 2


def decode(b):
    """文字のファイル。どの文字コードか分からなければ ValueError（読めたことにしない）"""
    for bom, enc in ((b'\xef\xbb\xbf', 'utf-8-sig'), (b'\xff\xfe', 'utf-16'), (b'\xfe\xff', 'utf-16')):
        if b.startswith(bom):
            return b.decode(enc)
    if b'\0' in b:
        raise ValueError('文字のファイルではない')
    if b'\x1b$' in b:
        return b.decode('iso2022_jp')
    try:
        return b.decode('utf-8')
    except UnicodeDecodeError:
        return b.decode('cp932')


def text(path):
    with open(path, 'rb') as f:
        s = decode(f.read())
    more, media = [], [False]

    def embedded(m):
        kind = m[1].lower()
        if 'font' in kind or 'woff' in kind:
            return ''
        if kind.startswith('text/') or 'json' in kind or 'svg' in kind:
            try:
                more.append(decode(base64.b64decode(m[2] + '=' * (-len(m[2]) % 4))))
                return ''
            except ValueError:
                pass
        media[0] = True
        return ''
    s = re.sub(r'data:([\w/+.-]{0,80})(?:;[\w=.-]{1,60}){0,4};base64,([A-Za-z0-9+/=]*)', embedded, s)
    s = '\n'.join([s] + more)
    if os.path.splitext(path)[1].lower() in ('.html', '.htm', '.svg', '.xml'):
        s += '\n' + html.unescape(re.sub(r'<[^<>]{0,5000}>', '', s))      # <span>名前</span>様
    return s, media[0]


def read(path):
    """(中の文字, 見ていない画像があるか)。読めなければ例外"""
    ext = os.path.splitext(path)[1].lower()
    if ext in IWORK:
        return iwork(path)
    if os.path.isfile(path):
        for exts, fn in ((OFFICE, office), (('.pdf',), pdf), (TEXT, text)):
            if ext in exts:
                return fn(path)
    raise ValueError('読めない種類')


def find(s):
    s, hits = unicodedata.normalize('NFKC', s), []
    for kind, keep, rx in RULES:
        got = {re.sub(r'\s', '', m[0]) for m in rx.finditer(s)}
        if kind == '宛名':
            got = {x for x in got if x not in NOT_NAME and not x.endswith(NOT_END)}
        if got:
            eg = '（' + '、'.join(sorted({x[:keep] + '…' for x in got})[:3]) + '）' if keep else ''
            hits.append(f'{kind}らしい物{len(got)}種{eg}')
    return hits


def look(path, name=''):
    hits = ['名前に' + x for x in find(name or os.path.basename(path))]
    try:
        s, media = read(path)
    except Exception:      # 壊れた物・鍵付き・知らない形。1つのために下見全体を止めない
        return hits, NONE
    return hits + find(s), PART if media else ''
