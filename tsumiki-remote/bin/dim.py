#!/usr/bin/python3
"""Mac の画面をいちばん暗くする（明るさ0）。眠らせないのでロックは掛からない。

  dim.py          明るさを 0 にする
  dim.py 0.8      その明るさにする（0〜1）
  dim.py --get    いまの明るさを出す

明るさを変えられる画面（内蔵・Apple 製）だけに効く。1枚も変えられなければ終了コード1、
一部の画面だけ変えられなかったら 2（他社製の外付けなど）。
"""
import ctypes
import sys
import time

CG = ctypes.CDLL('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
DS = ctypes.CDLL('/System/Library/PrivateFrameworks/DisplayServices.framework/DisplayServices')
DS.DisplayServicesSetBrightness.argtypes = [ctypes.c_uint32, ctypes.c_float]
DS.DisplayServicesGetBrightness.argtypes = [ctypes.c_uint32, ctypes.POINTER(ctypes.c_float)]

ids = (ctypes.c_uint32 * 16)()
n = ctypes.c_uint32()
CG.CGGetOnlineDisplayList(16, ids, ctypes.byref(n))

arg = sys.argv[1] if len(sys.argv) > 1 else '0'
want = None if arg == '--get' else min(1.0, max(0.0, float(arg)))


def read(d):
    now = ctypes.c_float(-1)
    return now.value if DS.DisplayServicesGetBrightness(d, ctypes.byref(now)) == 0 else None


ok = ng = 0
for d in ids[:n.value]:
    if want is None:
        done = read(d) is not None
    else:
        done = False
        if DS.DisplayServicesSetBrightness(d, want) == 0:
            # 読み返しが遅れることがあるので、1秒まで待つ
            for _ in range(10):
                v = read(d)
                if v is not None and abs(v - want) <= 0.02:
                    done = True
                    break
                time.sleep(0.1)
    if done:
        ok += 1
        print('%d %.3f' % (d, read(d)))
    else:
        ng += 1
        print('%d 変えられない' % d, file=sys.stderr)
sys.exit(1 if not ok else 2 if ng else 0)
