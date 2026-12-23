#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""このセッションの制作物を、共有フォルダ「つみきリモート制作物_work」にもコピーする。

    python3 ~/制作物/tsumiki_work.py              このセッションのフォルダの物を全部
    python3 ~/制作物/tsumiki_work.py 名前.pdf …   その名前の物だけ
    python3 ~/制作物/tsumiki_work.py --dry        何をコピーするか見るだけ（書かない）

つみきリモートの「共有フォルダ」の札（2026-12-23 本人の依頼）が呼ぶ。
  ・元（Kodai/04_つみきリモート制作物/<席の名前>）は読むだけ。消さない・動かさない。
  ・先は <_work>/<席の名前>/。中身が同じ物は飛ばし、同じ名前で中身が違えば「名前(2)」で置く（上書きしない）。
  ・_work が見えないときは作らずに止まる（自分で作ると、共有されていない別のフォルダになる）。
⚠️ 試すときは TSUMIKI_WORK_ROOT と、tsumiki_out.py の TSUMIKI_OUT_ROOT / TSUMIKI_OUT_MAP に作業用の場所を渡す。
"""
import os, shutil, subprocess, sys, unicodedata

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.environ.get('TSUMIKI_WORK_ROOT') or os.path.expanduser(
    '~/Library/Mobile Documents/com~apple~CloudDocs/つみきリモート制作物_work')
BUNDLES = ('.key', '.numbers', '.pages', '.app', '.band', '.rtfd')   # フォルダの形でも1つの物として扱う
LIMIT = 120   # iCloud の読み書きが返らないときに止める秒数（1つごと）


def nfc(s):
    return unicodedata.normalize('NFC', s)


def run(*cmd):
    return subprocess.run(cmd, capture_output=True, text=True, timeout=LIMIT)


def items(src):
    for d, dirs, files in os.walk(src):
        packs = [x for x in dirs if x.lower().endswith(BUNDLES)]
        dirs[:] = sorted(x for x in dirs if x not in packs and not x.startswith('.'))
        for n in sorted(files + packs):
            p = os.path.join(d, n)
            if not n.startswith('.') and not os.path.islink(p):
                yield os.path.relpath(p, src)


def same(a, b):
    r = run('/usr/bin/diff', '-rq', a, b)
    if r.returncode > 1:
        raise OSError(r.stderr.strip() or '中身を比べられない')
    return r.returncode == 0


def place(src, dst):
    """置く先。同じ中身がもうあれば None"""
    stem, ext = os.path.splitext(dst)
    n, p = 1, dst
    while os.path.lexists(p):
        if same(src, p):
            return None
        n += 1
        p = f'{stem}({n}){ext}'
    return p


def copy(src, dst):
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    tmp = os.path.join(os.path.dirname(dst), f'.tsumiki_work_{os.getpid()}.tmp')
    try:
        r = run('/bin/cp', '-Rp', src, tmp)
        if r.returncode:
            raise OSError(r.stderr.strip())
        if not same(src, tmp):
            raise OSError('コピーした中身が元と違う')
        if os.path.lexists(dst):
            raise OSError('同じ名前の物が途中で現れた')
        os.rename(tmp, dst)
    finally:          # 自分が作った途中の物だけ片づける
        if os.path.isdir(tmp):
            shutil.rmtree(tmp, ignore_errors=True)
        elif os.path.lexists(tmp):
            os.unlink(tmp)


def main(argv):
    dry = '--dry' in argv
    want = {nfc(os.path.basename(a)) for a in argv if a != '--dry'}
    if any(a.startswith('-') for a in want):
        sys.exit('使い方：tsumiki_work.py [--dry] [名前 …]')
    if not os.path.isdir(ROOT):
        sys.exit('✗ 共有フォルダ「つみきリモート制作物_work」が見えません。作らずに止めました')
    r = run(sys.executable, os.path.join(HERE, 'tsumiki_out.py'), '--dir')
    src = r.stdout.strip()
    if r.returncode or not os.path.isdir(src):
        sys.exit('✗ この席のフォルダが分かりません：' + r.stderr.strip())
    name = os.path.basename(src)
    all_ = list(items(src))
    todo = [x for x in all_ if not want or nfc(os.path.basename(x)) in want]
    bad = len(want - {nfc(os.path.basename(x)) for x in all_})
    for w in sorted(want - {nfc(os.path.basename(x)) for x in all_}):
        print('✗ 見つからない：' + w)
    if not todo:
        print(f'コピーする物がありません（{name}）')
        return 1 if bad else 0
    done = skip = 0
    for x in todo:
        try:
            dst = place(os.path.join(src, x), os.path.join(ROOT, name, x))
            if dst is None:
                skip += 1
                print('＝ もうある：' + x)
                continue
            if not dry:
                copy(os.path.join(src, x), dst)
            done += 1
            print(('・ 予定：' if dry else '✓ ') + os.path.relpath(dst, ROOT))
        except (OSError, subprocess.TimeoutExpired) as e:
            bad += 1
            print(f'✗ できなかった：{x}（{e}）')
    print(f'コピー{"予定" if dry else ""} {done}・もうある {skip}・できなかった {bad}')
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
