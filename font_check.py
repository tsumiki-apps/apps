#!/usr/bin/env python3
"""HTML の文字が実際にどのフォントで描かれたかを1文字ずつ調べる（2026-12-01 本人：日本語の文中の英単語・英字も SF Hello に）。
  python3 font_check.py <HTML>   → 種類（英字・数字／記号／日本語）ごとに使われたフォントと文字を出す。
  英字・数字の行に SF Hello 以外が出たら終了コード1。"""
import json, subprocess, time, urllib.request, sys, os, websocket, collections
SRC=os.path.abspath(sys.argv[1]); CH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"; PORT=9345
p=subprocess.Popen([CH,"--headless=new","--disable-gpu",f"--remote-debugging-port={PORT}","--user-data-dir=/private/tmp/claude-501/fcprof","--remote-allow-origins=*","--window-size=1920,1080","about:blank"],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
try:
    for _ in range(60):
        try:
            t=[x for x in json.load(urllib.request.urlopen(f"http://127.0.0.1:{PORT}/json/list")) if x['type']=='page']
            if t: break
        except Exception: pass
        time.sleep(.5)
    ws=websocket.create_connection(t[0]['webSocketDebuggerUrl'],timeout=60); n=[0]
    def c(m,**pr):
        n[0]+=1; ws.send(json.dumps({'id':n[0],'method':m,'params':pr}))
        while True:
            r=json.loads(ws.recv())
            if r.get('id')==n[0]: return r.get('result',{})
    c('Page.enable'); c('DOM.enable'); c('CSS.enable')
    c('Page.navigate',url='file://'+SRC); time.sleep(4)
    c('Runtime.evaluate',expression=r"""(()=>{const w=document.createTreeWalker(document.body,NodeFilter.SHOW_TEXT);const a=[];while(w.nextNode())a.push(w.currentNode);
    for(const t of a){if(!t.data.trim())continue;const f=document.createDocumentFragment();for(const ch of t.data){if(/\s/.test(ch)){f.append(ch);continue}const s=document.createElement('span');s.className='zz';s.textContent=ch;f.append(s)}t.replaceWith(f)}})()""")
    time.sleep(1)
    root=c('DOM.getDocument',depth=-1)['root']['nodeId']
    ids=c('DOM.querySelectorAll',nodeId=root,selector='span.zz')['nodeIds']
    res=collections.defaultdict(collections.Counter)
    for i in ids:
        ch=c('DOM.getOuterHTML',nodeId=i)['outerHTML'].split('>',1)[1].rsplit('<',1)[0]
        fs=c('CSS.getPlatformFontsForNode',nodeId=i).get('fonts',[])
        k='英字・数字' if ch.isascii() and ch.isalnum() else ('記号(ASCII)' if ch.isascii() else '日本語・全角')
        for f in fs: res[(k,f['familyName'])][ch]+=1
    bad=False
    for (k,f),cnt in sorted(res.items()):
        print(k,'|',f,'|',sum(cnt.values()),'文字 |',''.join(sorted(cnt))[:80])
        if k=='英字・数字' and f!='SF Hello': bad=True
finally: p.kill()
if bad: sys.exit('✗ 英字・数字に SF Hello 以外のフォントがある')
print('✓ 英字・数字はすべて SF Hello')
