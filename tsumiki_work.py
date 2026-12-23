#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""このセッションの制作物を、共有フォルダ「つみきリモート制作物_work」にもコピーする。

    python3 ~/制作物/tsumiki_work.py              このセッションのフォルダの物を全部（返信文の下書きは除く）
    python3 ~/制作物/tsumiki_work.py 名前.pdf …   その名前の物だけ（サブフォルダの物は sub/名前.pdf）
    python3 ~/制作物/tsumiki_work.py --dry        何をコピーするか見るだけ（どこにも書かない）

つみきリモートの「共有フォルダ」の札（2026-12-23 本人の依頼）が呼ぶ。
  ・元（Kodai/04_つみきリモート制作物/<席の名前>）は読むだけ。消さない・動かさない・作らない。
  ・先は <_work>/<席の名前>/。中身が同じ物は飛ばし、同じ名前で中身が違えば「名前(2)」で置く（上書きしない）。
  ・_work に、この道具が作ったのではない同じ名前のフォルダがあれば、混ぜずに「席の名前(2)」にする
    （作ったフォルダの控え＝~/.cache/tsumiki/work_sessions.json）。
  ・「…_返信.txt」は既定で入れない（共有相手に見せる物ではない）。名前を指定したときだけ入れる。
  ・飛ばした物・読めなかった物は必ず表示する。_work が見えないときは作らずに止まる。
⚠️ 試すときは TSUMIKI_WORK_ROOT と、TSUMIKI_OUT_ROOT / TSUMIKI_OUT_MAP に作業用の場所を渡す
   （途中の物と控えは TSUMIKI_WORK_ROOT の隣 .work_state に置かれ、本物の控えを汚さない）。
"""
import fcntl, json, os, re, shutil, signal, subprocess, sys, time, unicodedata

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import tsumiki_out as out

TEST_ROOT = os.environ.get('TSUMIKI_WORK_ROOT')
ROOT = TEST_ROOT or os.path.expanduser('~/Library/Mobile Documents/com~apple~CloudDocs/つみきリモート制作物_work')
STATE = (os.path.join(os.path.dirname(os.path.abspath(TEST_ROOT)), '.work_state') if TEST_ROOT
         else os.path.expanduser('~/.cache/tsumiki'))
MAP_FILE = os.path.join(STATE, 'work_sessions.json')
TMP_DIR = os.path.join(STATE, 'work_tmp')   # 途中の物は共有フォルダの外に置く（止められても相手に見えない）
BUNDLES = ('.key', '.numbers', '.pages', '.app', '.band', '.rtfd')   # フォルダの形でも1つの物として扱う
REPLY_RE = re.compile(r'_返信(\(\d+\))?\.txt$')
LIMIT = 100   # iCloud の読み書きが返らないときに止める秒数（1つごと）


class Stop(Exception):
    pass


def nfc(s):
    return unicodedata.normalize('NFC', s)


def wait(fn, what):
    st, v = out.within(fn, 20)
    if st == 'timeout':
        raise Stop('iCloud が返りません：' + what)
    if st == 'error':
        raise v
    return v


def run(*cmd):
    return subprocess.run(cmd, capture_output=True, text=True, timeout=LIMIT)


def seat_name():
    """この席のフォルダの名前。控えを読むだけ（tsumiki_out.py --dir と違い、フォルダを作らない）"""
    key = os.environ.get('CLAUDE_CODE_SESSION_ID', '') or (
        'seat:' + (out.tmux('display', '-p', '#{session_name}') or 'none') + ':' + time.strftime('%Y-%m-%d'))
    got = out.load_map().get(key)
    if not got:
        raise Stop('この席ではまだ制作物を置いていません（/clear のあとなら、前の席のフォルダは別の扱いです）')
    return got['name']


def scan(src):
    """(コピーできる物, 飛ばす物, 読めなかった物)"""
    ok, skip, bad = [], [], []
    for d, dirs, files in os.walk(src, onerror=lambda e: bad.append(os.path.relpath(e.filename, src))):
        links = [x for x in dirs if os.path.islink(os.path.join(d, x))]
        packs = [x for x in dirs if x.lower().endswith(BUNDLES) and x not in links]
        hidden = [x for x in dirs if x.startswith('.')]
        dirs[:] = sorted(x for x in dirs if x not in packs + links + hidden)
        for n in sorted(files + packs + links + hidden):
            p = os.path.join(d, n)
            if n == '.DS_Store':
                continue
            (skip if n.startswith('.') or os.path.islink(p) else ok).append(os.path.relpath(p, src))
    return ok, skip, bad


def same(a, b):
    if os.path.isdir(a) != os.path.isdir(b):
        return False
    r = run('/usr/bin/diff', '-rq', a, b)
    if r.returncode > 1:
        raise OSError(r.stderr.strip() or '中身を比べられない')
    return r.returncode == 0


def place(src, dst):
    """(置く先, もうある名前)。どちらか片方だけが入る"""
    d, base = os.path.split(dst)
    m = re.match(r'(.+?)((?:\.tar)?\.[^.]+)$', base)
    stem, ext = m.groups() if m else (base, '')
    n, p = 1, dst
    while os.path.lexists(p):
        if same(src, p):
            return None, p
        n += 1
        p = os.path.join(d, f'{stem}({n}){ext}')
    return p, None


def copy(src, dst):
    if not os.path.isdir(ROOT):
        raise OSError('共有フォルダが途中で見えなくなった')
    tmp = os.path.join(TMP_DIR, 'item')
    try:
        r = run('/bin/cp', '-Rp', src, tmp)
        if r.returncode:
            raise OSError(r.stderr.strip())
        if not same(src, tmp):
            raise OSError('コピーした中身が元と違う')
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        if os.path.lexists(dst):
            raise OSError('同じ名前の物が途中で現れた')
        os.rename(tmp, dst)
    finally:
        clear_tmp()


def clear_tmp():
    """この道具の途中の物だけを片づける（錠を持っているあいだだけ呼ぶ）"""
    tmp = os.path.join(TMP_DIR, 'item')
    if os.path.isdir(tmp) and not os.path.islink(tmp):
        shutil.rmtree(tmp, ignore_errors=True)
    elif os.path.lexists(tmp):
        os.unlink(tmp)


def load_map():
    if not os.path.exists(MAP_FILE):
        return {}
    with open(MAP_FILE, encoding='utf-8') as f:
        return json.load(f)


def dest_name(name, m):
    if name in m:
        return m[name]
    cand, n = name, 2
    while cand in m.values() or os.path.lexists(os.path.join(ROOT, cand)):
        cand, n = f'{name}({n})', n + 1
    return cand


def choose(ok, want):
    """(コピーする物, 見つからない名前, 除いた返信文)"""
    if not want:
        rep = [x for x in ok if REPLY_RE.search(nfc(x))]
        return [x for x in ok if x not in rep], [], rep
    todo, miss = [], []
    for w in want:
        hit = [x for x in ok if nfc(x if '/' in w else os.path.basename(x)) == w]
        if len(hit) > 1:
            raise Stop(f'「{w}」が{len(hit)}つあります。どれかを指定してください：' + '・'.join(hit))
        todo += [x for x in hit if x not in todo]
        if not hit:
            miss.append(w)
    return todo, miss, []


def work(argv):
    dry = '--dry' in argv
    args = [a for a in argv if a != '--dry']
    if any(a.startswith('-') for a in args):
        raise Stop('使い方：tsumiki_work.py [--dry] [名前 …]')
    if not wait(lambda: os.path.isdir(ROOT), '共有フォルダ'):
        raise Stop('共有フォルダ「つみきリモート制作物_work」が見えません。作らずに止めました')
    name = seat_name()
    src = os.path.join(out.ROOT, name)
    if not wait(lambda: os.path.isdir(src), '席のフォルダ'):
        raise Stop(f'席のフォルダ「{name}」がありません（保存版へ移したあとなど）')
    want = []
    for a in args:
        a = os.path.relpath(a, src) if os.path.isabs(a) else os.path.normpath(a)
        want.append(nfc(a))
    ok, skip, unread = wait(lambda: scan(src), '席のフォルダの一覧')
    todo, miss, reply = choose(ok, want)
    for x in miss:
        print('✗ 見つからない（または飛ばす種類の物）：' + x)
    for x in unread:
        print('✗ 読めないフォルダ：' + x)
    for x in reply:
        print('－ 入れない（返信文）：' + x)
    for x in skip:
        print('－ 入れない（隠しファイル・リンク）：' + x)
    bad = len(miss) + len(unread)
    if not todo:
        print(f'✗ コピーする物がありません（{name}）')
        return 1
    m = load_map()
    dest = dest_name(name, m)
    if dest != name:
        print(f'（_work に別の「{name}」があるので「{dest}」に入れます）')
    if not dry and name not in m:
        m[name] = dest
        with open(MAP_FILE + '.tmp', 'w', encoding='utf-8') as f:
            json.dump(m, f, ensure_ascii=False, indent=0)
        os.replace(MAP_FILE + '.tmp', MAP_FILE)
    done = had = 0
    for x in todo:
        try:
            first = os.path.join(ROOT, dest, x)
            dst, got = place(os.path.join(src, x), first)
            if got:
                had += 1
                print('＝ もうある：' + os.path.relpath(got, ROOT))
                continue
            if not dry:
                copy(os.path.join(src, x), dst)
            done += 1
            print(('・ 予定：' if dry else '✓ ') + os.path.relpath(dst, ROOT)
                  + ('（前の版も残っています。新しいのはこちら）' if dst != first else ''), flush=True)
        except (OSError, subprocess.TimeoutExpired) as e:
            bad += 1
            print(f'✗ できなかった：{x}（{e}）')
    print(f'コピー{"予定" if dry else ""} {done}・もうある {had}・できなかった {bad}')
    return 1 if bad else 0


def main(argv):
    signal.signal(signal.SIGTERM, lambda *a: sys.exit(143))   # 止められても finally で片づける
    try:
        if '--dry' in argv:
            return work(argv)
        os.makedirs(TMP_DIR, exist_ok=True)
        with open(os.path.join(STATE, 'work.lock'), 'w') as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise Stop('ほかの席がコピー中です。少し待ってからもう一度')
            clear_tmp()
            return work(argv)
    except (Stop, OSError, ValueError) as e:
        print('✗ ' + str(e))
        return 1


if __name__ == '__main__':
    rc = main(sys.argv[1:])
    sys.stdout.flush()
    os._exit(rc)   # 返らない iCloud の読み出しが残っていても終わる
