#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""共有フォルダへコピーする前に、中の文字に個人情報らしい物がないか下見する（tsumiki_work.py --dry が呼ぶ）。

look(パス) → ([見つかった物の説明], 中の文字を読めたか)
  読める：文字のファイル・HTML・PDF・Word/PowerPoint/Excel・Keynote/Numbers/Pages（フォルダの形も）
  読めない：画像・動画・zip など（呼ぶ側が「中を見ていない」と出す）。中に入っている画像の文字も読めない。
⚠️ 目安だけ。敬称のない氏名・店名・私用かどうかは見分けられない。0件＝安全ではない。
見つけた値はそのまま出さない（報告や記録に写らないように、頭の3文字だけ）。
"""
import io, os, re, subprocess, zipfile

TEXT = ('.txt', '.md', '.csv', '.tsv', '.html', '.htm', '.json', '.svg', '.xml', '.py', '.js', '.css', '.vcf', '.ics')
OFFICE = ('.docx', '.pptx', '.xlsx')
IWORK = ('.key', '.numbers', '.pages')
NOT_NAME = ('お客様', '皆様', '各様', '同様', '仕様', '模様', '多様', '一様', '異様', '有様', '神様', '王様', '奥様', '子様',
            '客様', '何様', '左様', '両様', '逆様')
RULES = (
    ('メール', re.compile(r'[\w.+-]{2,}@[\w-]{2,}(?:\.[\w-]+)*\.[a-z]{2,}', re.A)),
    ('電話', re.compile(r'(?<![\w.-])(?:0\d{1,3}-\d{2,4}-\d{4}|0[5789]0\d{8}|\+81[ -]?\d[\d -]{7,12}\d)(?![\w-])', re.A)),
    ('住所', re.compile(r'〒\s*\d{3}-?\d{4}|[都道府県][一-龠ぁ-んァ-ヶ]{1,8}[市区町村][一-龠ぁ-んァ-ヶ]{0,10}[\d０-９]+(?:丁目|番|[-－−][\d０-９])')),
    ('宛名', re.compile(r'[一-龠ァ-ヶー]{1,8}様(?![子々式相態])')),
    ('Macの利用者名', re.compile(r'/Users/[\w.-]+', re.A)),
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
    return '\n'.join(unsnappy(z.read(n)).decode('utf-8', 'ignore') for n in z.namelist() if n.endswith('.iwa'))


def read(path):
    """中の文字。読めない種類なら None"""
    ext = os.path.splitext(path)[1].lower()
    if ext in IWORK:
        if os.path.isdir(path):
            path = os.path.join(path, 'Index.zip')
        with zipfile.ZipFile(path) as z:
            if not any(n.endswith('.iwa') for n in z.namelist()) and 'Index.zip' in z.namelist():
                with zipfile.ZipFile(io.BytesIO(z.read('Index.zip'))) as y:
                    return iwa_text(y)
            return iwa_text(z)
    if os.path.isdir(path):
        return None
    if ext in OFFICE:
        with zipfile.ZipFile(path) as z:
            s = ''.join(re.sub(r'</(?:\w+:)?(?:p|si|row)>', '\n', z.read(n).decode('utf-8', 'ignore'))
                        for n in z.namelist() if n.endswith('.xml'))
        return re.sub(r'<[^>]+>', '', s)
    if ext == '.pdf':
        r = subprocess.run(['/opt/homebrew/bin/pdftotext', path, '-'], capture_output=True, timeout=30)
        if r.returncode:
            raise OSError('PDF を読めない')
        s = r.stdout.decode('utf-8', 'ignore')
        return s if s.strip() else None      # 画像だけの PDF
    if ext in TEXT:
        with open(path, 'rb') as f:
            s = f.read().decode('utf-8', 'ignore')
        return re.sub(r'data:[\w/+.-]+;base64,[A-Za-z0-9+/=]+', '', s)
    return None


def look(path):
    try:
        s = read(path)
    except (OSError, ValueError, IndexError, zipfile.BadZipFile, subprocess.TimeoutExpired):
        return [], False
    if s is None:
        return [], False
    hits = []
    for kind, rx in RULES:
        got = {m[0] for m in rx.finditer(s)}
        if kind == '宛名':
            got = {x for x in got if not x.endswith(NOT_NAME)}
        if got:
            hits.append(f'{kind}らしい物{len(got)}種（{"、".join(x[:3] + "…" for x in sorted(got)[:3])}）')
    return hits, True
