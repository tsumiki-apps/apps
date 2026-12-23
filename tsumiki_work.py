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
  ・コピーした時の元の指紋（sha256）を控える（work_copied.json）。共有フォルダの中で Keynote などが開かれると、
    文を直していなくても中身と形（ファイル→フォルダ）が変わる。中身を比べるだけだと「別の物」に見えて
    前の版をもう一度入れてしまうので、元が同じなら「もうある」とする（2026-12-23 に実際に起きた）。
  ・別名の「(2)」は、いっしょにコピーするほかの物の名前を避ける（前の版が新しい版の名前を取らない）。
  ・--dry は、中の文字に個人情報らしい物があれば「要確認」、画像などは「中を見ていない」と出す（tsumiki_work_look.py）。
  ・飛ばした物・読めなかった物は必ず表示する。_work が見えないときは作らずに止まる。
⚠️ 試すときは TSUMIKI_WORK_ROOT と、TSUMIKI_OUT_ROOT / TSUMIKI_OUT_MAP に作業用の場所を渡す
   （途中の物と控えは TSUMIKI_WORK_ROOT の隣 .work_state に置かれ、本物の控えを汚さない）。
"""
import fcntl, hashlib, json, os, re, shutil, signal, subprocess, sys, time, unicodedata

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import tsumiki_out as out
from tsumiki_work_look import look

TEST_ROOT = os.environ.get('TSUMIKI_WORK_ROOT')
ROOT = TEST_ROOT or os.path.expanduser('~/Library/Mobile Documents/com~apple~CloudDocs/つみきリモート制作物_work')
STATE = (os.path.join(os.path.dirname(os.path.abspath(TEST_ROOT)), '.work_state') if TEST_ROOT
         else os.path.expanduser('~/.cache/tsumiki'))
MAP_FILE = os.path.join(STATE, 'work_sessions.json')
COPIED_FILE = os.path.join(STATE, 'work_copied.json')   # {元の席/名前: {元の指紋: _work の中の場所}}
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


def digest(p):
    """中身の指紋。フォルダの形の物は、中の名前と中身をまとめて1つにする"""
    h = hashlib.sha256()
    if not os.path.isdir(p):
        files = [(p, '')]
    else:
        files = sorted((os.path.join(d, n), os.path.relpath(os.path.join(d, n), p))
                       for d, _, ns in os.walk(p) for n in ns if n != '.DS_Store')
    for f, rel in files:
        one = hashlib.sha256()
        with open(f, 'rb') as fh:
            while b := fh.read(1 << 20):
                one.update(b)
        h.update(rel.encode() + b'\0' + one.digest())
    return h.hexdigest()


def slow(fn, what):
    """iCloud の読み出しが返らないときは、その1つだけをあきらめる"""
    st, v = out.within(fn, LIMIT)
    if st == 'timeout':
        raise OSError('iCloud が返りません：' + what)
    if st == 'error':
        raise v
    return v


def place(src, dst, taken=()):
    """(置く先, もうある名前)。どちらか片方だけが入る。taken＝ほかの物が使う名前（避ける）"""
    d, base = os.path.split(dst)
    m = re.match(r'(.+?)((?:\.tar)?\.[^.]+)$', base)
    stem, ext = m.groups() if m else (base, '')
    n, p = 1, dst
    if v := re.match(r'(.+)\((\d+)\)$', stem):     # 「名前(2)」の次は「名前(2)(2)」でなく「名前(3)」
        stem, n = v[1], int(v[2])
    while os.path.lexists(p) or nfc(p) in taken:
        if os.path.lexists(p) and same(src, p):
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


def load_map(path=None):
    path = path or MAP_FILE
    if not os.path.exists(path):
        return {}
    with open(path, encoding='utf-8') as f:
        return json.load(f)


def save_map(path, m):
    with open(path + '.tmp', 'w', encoding='utf-8') as f:
        json.dump(m, f, ensure_ascii=False, indent=0)
    os.replace(path + '.tmp', path)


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
        save_map(MAP_FILE, m)
    copied = load_map(COPIED_FILE)
    names = {x: nfc(os.path.join(ROOT, dest, x)) for x in todo}
    used = set()                 # この回に決めた名前（--dry では実物がまだ無いので、これで重なりを防ぐ）
    done = had = warn = 0
    for x in todo:
        try:
            here, first = os.path.join(src, x), os.path.join(ROOT, dest, x)
            key, sha = nfc(name + '/' + x), slow(lambda: digest(here), x)
            log = copied.setdefault(key, {})
            old = log.get(sha)
            if old and os.path.lexists(os.path.join(ROOT, old)):
                had += 1
                print('＝ もうある：' + old)
                continue
            taken = used | {v for k, v in names.items() if k != x}
            dst, got = place(here, first, taken)
            if not got and not dry:
                copy(here, dst)
            put = os.path.relpath(got or dst, ROOT)
            if not dry:
                log[sha] = put
                save_map(COPIED_FILE, copied)
            if got:
                had += 1
                print('＝ もうある：' + put)
                continue
            used.add(nfc(dst))
            done += 1
            print(('・ 予定：' if dry else '✓ ') + put
                  + (f'（元は「{x}」。同じ名前の別の物があるので名前を変えます）' if dst != first else ''), flush=True)
            if dry:
                hits, seen = slow(lambda: look(here), x)
                warn += bool(hits) or not seen
                if hits:
                    print('   ⚠ 要確認：' + '・'.join(hits))
                if not seen:
                    print('   ⚠ 中を見ていない（画像など）。開いて確かめる')
        except (OSError, subprocess.TimeoutExpired) as e:
            bad += 1
            print(f'✗ できなかった：{x}（{e}）')
    print(f'コピー{"予定" if dry else ""} {done}・もうある {had}・できなかった {bad}' + (f'・要確認 {warn}' if dry else ''))
    if dry:
        print('（下見は文字だけの目安です。敬称のない氏名・店名・私用かどうか・中の画像は見分けられません）')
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
