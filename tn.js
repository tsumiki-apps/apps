/* ================================================================
   つみき用「動きの下ごしらえ」JS  v1  (2026-09-09)

   tn.css の相棒。CSS では書けないものだけを持つ。
     1. rnd()        …… 決定論の擬似乱数（Math.random() の置き換え）
     2. reveal()     …… 見えたら再生・押したらもう一度
     3. play()       …… 一回きりの動き（揺れる・弾む）を鳴らし直す   (2026-11-29)
     4. stagger()    …… 順番に少しずつずらす（チェックを上から順に）
     5. closeSheet() …… シートを下げてから閉じる
     6. （自動）     …… .tn-ripple に押した位置を渡す
     7. swipe()      …… 右へすべらせて確定

   考え方の出どころ: lieflat-charts（PolyForm Noncommercial）。
   ライセンスが非商用なので**コードは写していない**。借りたのは
   「デモの乱数は決定論にする」「再生前に必ずタイマーを掃除する」
   という2つの考え方だけで、中身はつみき用に書き直したもの。
   調査 → ~/Library/Mobile Documents/com~apple~CloudDocs/Kodai/00_Tsumiki/17_調べもの・道具/道具としらべ/単発まとめ/V1/メモ/lieflat-charts_調査と採用可否_2026-09-08.md

   使い方: 単一HTMLの <script> にこのまま貼る（or python3 inject_tn.py <HTML>）。
   ぶら下がる名前は window.TN の1つだけ。既存コードとぶつからない。
   ================================================================ */
(function (global) {
  'use strict';

  /* ── 1 · 決定論の擬似乱数 ────────────────────────────────
     Math.random() を使わない。リロードのたびに形が変わると、
     スクショも録画も「前と同じか」の見比べも全部あてにならなくなる。
     つみきは「架空データの複製から画面を撮る」運用（お返事カード・IG投稿）
     をしているので、ここが変わると成果物が毎回ちがう絵になる。

     同じ (i, k) を渡せば、いつ・どの端末で呼んでも同じ 0〜1 が返る。
     i = 何番目か、k = 用途の区別（x座標なら 0、y座標なら 1、など）。

     ※ 参考にした式（`((i*73856093)^(k*19349663))%1000/1000`）は
       **k=0 のとき 0.000 / 0.093 / 0.186 … と等差の直線になる**（実測）。
       既定の k=0 でいちばん使うのに散らばらないので、ここは採らずに
       32bit のかき混ぜ（xor と乗算を交互に）に置き換えてある。     */
  function rnd(i, k) {
    var h = Math.imul((i | 0) + 0x9e3779b9, 0x85ebca6b);
    h ^= Math.imul(((k === undefined ? 0 : k) | 0) + 0xc2b2ae35, 0x27d4eb2f);
    h ^= h >>> 15; h = Math.imul(h, 0x2545f491);
    h ^= h >>> 13; h = Math.imul(h, 0x3d73373b);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  }

  /* lo〜hi に散らす（rnd の範囲つき版） */
  function rndIn(i, k, lo, hi) {
    return lo + rnd(i, k) * (hi - lo);
  }

  /* 配列から決定論的に1つ選ぶ（アイコン・色・名前のダミー割り当て用） */
  function pick(list, i, k) {
    if (!list || !list.length) return undefined;
    return list[Math.floor(rnd(i, k) * list.length) % list.length];
  }

  /* 配列を決定論的に並べ替える（シャッフルしたいが毎回同じ順がいいとき） */
  function shuffle(list, k) {
    return list
      .map(function (v, i) { return [rnd(i, k), v]; })
      .sort(function (a, b) { return a[0] - b[0]; })
      .map(function (p) { return p[1]; });
  }

  /* ── 2 · 見えたら再生・押したらもう一度 ──────────────────
     画面に入ってから描く。入場アニメが「スクロールする前に終わっていた」
     を防ぐ。押すともう一度。

     肝は**再生前にタイマーを全部消すこと**。消さないと、連打したぶん
     setInterval が積み上がって、だんだん速くなる／二重に描かれる。

       TN.reveal('chart', function (el, ctx) {
         el.innerHTML = '';
         ctx.keep(setInterval(tick, 16));   // ← 自分で作ったタイマーは keep に預ける
         if (ctx.reduced) { drawInstantly(el); return; }   // 動きを減らす設定のとき
         drawWithAnimation(el);
       });

     opt: { threshold: 0.3, replay: true, once: true }
       threshold … どれだけ見えたら再生するか（0〜1）
       replay    … クリックで再生し直すか（既定 true）
       once      … 一度再生したら監視をやめるか（既定 true）             */

  var kept = new Map();   // 要素 → そこで動いているタイマーの控え

  function clearKept(el) {
    var list = kept.get(el) || [];
    for (var i = 0; i < list.length; i++) {
      clearTimeout(list[i]);
      clearInterval(list[i]);
    }
    kept.set(el, []);
  }

  function reduced() {
    return !!(global.matchMedia &&
      global.matchMedia('(prefers-reduced-motion: reduce)').matches);
  }

  function reveal(target, draw, opt) {
    var el = typeof target === 'string' ? document.getElementById(target) : target;
    if (!el || typeof draw !== 'function') return null;

    var o = opt || {};
    var threshold = o.threshold === undefined ? 0.3 : o.threshold;
    var replay = o.replay === undefined ? true : o.replay;
    var once = o.once === undefined ? true : o.once;
    var fallback = o.fallback === undefined ? 1200 : o.fallback;
    var drawn = false;

    function go() {
      drawn = true;
      clearKept(el);   // ← ここで kept.get(el) は必ず空配列になる
      draw(el, {
        rnd: rnd,
        reduced: reduced(),
        keep: function (id) { kept.get(el).push(id); return id; }
      });
    }

    // 動きを減らす設定なら、監視もアニメもせずその場で1回だけ描く
    if (reduced() || !global.IntersectionObserver) {
      go();
    } else {
      var io = new IntersectionObserver(function (entries) {
        if (!entries[0].isIntersecting) return;
        go();
        if (once) io.disconnect();
      }, { threshold: threshold });
      io.observe(el);

      /* 保険。**画面に寸法が無いところでは IntersectionObserver は永久に発火しない**
         （Claude のブラウザペインは innerWidth/innerHeight とも 0・2026-09-09 実測。
          スクショ用のヘッドレス、PDF書き出し、display:none の iframe も同じ）。
         そのまま放っておくと図が白いまま焼き付く。だから寸法が無いときだけ、
         少し待ってから描く。ふつうのブラウザの「下のほうにある要素」は
         寸法があるので、ここは通らない＝スクロールするまで待つ挙動のまま。 */
      if (fallback) {
        setTimeout(function () {
          if (drawn) return;
          if (!global.innerWidth || !global.innerHeight) go();
        }, fallback);
      }
    }

    if (replay) {
      el.style.cursor = 'pointer';
      el.addEventListener('click', go);
    }
    return go;   // 呼び出し側から手で再生したいとき用
  }

  /* 止める（要素を消す前に呼ぶ。タイマーの置き去りを防ぐ） */
  reveal.stop = function (target) {
    var el = typeof target === 'string' ? document.getElementById(target) : target;
    if (el) clearKept(el);
  };

  /* ── 3 · 一回きりの動きを鳴らし直す ─────────────────────
     TN.play(el, 'tn-shake')   入力ミスで揺らす
     TN.play(el, 'tn-pop')     お気に入りで弾ませる
     TN.play(el, 'tn-wiggle')  ベルを揺らす
     クラスを外して付け直すだけだと、同じ瞬間なのでブラウザが動きをやり直さない。
     間に offsetWidth を読んで「一度描き直させる」のが肝。終わったら自分で外す。 */
  function play(target, cls) {
    var el = typeof target === 'string' ? document.getElementById(target) : target;
    if (!el || !cls) return;
    el.classList.remove(cls);
    void el.offsetWidth;
    el.classList.add(cls);
    /* 外すのは「疑似要素ぶんも含めて全部の動きが終わってから」。
       tn-pop は本体の弾み(.45s)が先に終わり、まわりの点(::after)が後に残る。
       最初の animationend で外すと点が途中で消える。
       連打したときは古い待ちが新しいクラスを外さないよう、番号で見分ける。 */
    var token = (el._tnPlay = (el._tnPlay || 0) + 1);
    function off() { if (el._tnPlay === token) el.classList.remove(cls); }
    var list = el.getAnimations ? el.getAnimations({ subtree: true }).filter(function (a) {
      // 待つのは el 自身と el の ::before/::after の動きだけ。子の遷移は関係ない
      if (!a.effect || a.effect.target !== el) return false;
      return isFinite(a.effect.getComputedTiming().endTime);   // 回り続ける動き（tn-spin など）は待たない
    }) : [];
    if (list.length) {
      Promise.all(list.map(function (a) { return a.finished.catch(function () {}); })).then(off);
    } else {
      setTimeout(off, 1000);                   // 測れない環境の保険
    }
  }

  /* ── 4 · 順番に少しずつずらす ──────────────────────────
     TN.stagger(document.querySelectorAll('.todo .tn-check'),
                function (el) { el.checked = true; }, 120);
     上から順に 120ms ずつ遅らせて fn を呼ぶ。チェックを順に付ける・一覧を順に出す。
     連打しても積み上がらないよう、前の予約は消してから始める。
     動きを減らす設定なら、ずらさずに一度に全部。 */
  var staggerTimers = [];
  function stagger(list, fn, gap) {
    for (var t = 0; t < staggerTimers.length; t++) clearTimeout(staggerTimers[t]);
    staggerTimers = [];
    var items = Array.prototype.slice.call(list || []);
    var g = reduced() ? 0 : (gap === undefined ? 120 : gap);
    items.forEach(function (el, i) {
      if (!g) { fn(el, i); return; }
      staggerTimers.push(setTimeout(function () { fn(el, i); }, i * g));
    });
  }

  /* ── 5 · シートを動かしながら閉じる ──────────────────────
     el.close() だと一瞬で消える。TN.closeSheet(el) は下がり切ってから close する。 */
  function closeSheet(target) {
    var el = typeof target === 'string' ? document.getElementById(target) : target;
    if (!el || !el.open) return;
    if (el.classList.contains('tn-closing')) return;     // 閉じている途中にもう一度呼ばれても何もしない
    if (reduced()) { el.close(); return; }
    el.classList.add('tn-closing');
    function cleanup() {
      clearTimeout(el._tnCloseT);
      el.classList.remove('tn-closing');
      el.removeEventListener('animationend', onEnd);
      el.removeEventListener('close', cleanup);
    }
    function end() { var wasOpen = el.open; cleanup(); if (wasOpen) el.close(); }
    function onEnd(e) {
      // 中の部品（tn-count など）の動きの終わりもここへ泡立ってくるので、シート自身の下がる動きだけを見る
      if (e.target !== el || (e.animationName !== 'tn-sheet-out' && e.animationName !== 'tn-sheet-down')) return;
      end();
    }
    el.addEventListener('animationend', onEnd);
    // Esc や el.close() で先に閉じられたら、待ちを全部片づける（古い待ちが開き直したシートを閉じないように）
    el.addEventListener('close', cleanup);
    el._tnCloseT = setTimeout(end, 450);       // animationend が来ない環境の保険
  }

  /* ── 6 · 押した場所から広がる波（.tn-ripple） ──────────────
     読み込み時は document に聞き耳を立てるだけで、DOM は触らない。 */
  if (typeof document !== 'undefined') {
    document.addEventListener('pointerdown', function (e) {
      var el = e.target && e.target.closest && e.target.closest('.tn-ripple');
      if (!el || el.disabled || reduced()) return;
      var r = el.getBoundingClientRect();
      var x = e.clientX - r.left, y = e.clientY - r.top;
      // いちばん遠い角まで届く大きさ
      var far = Math.max(Math.hypot(x, y), Math.hypot(r.width - x, y),
                         Math.hypot(x, r.height - y), Math.hypot(r.width - x, r.height - y));
      el.style.setProperty('--tn-x', x + 'px');
      el.style.setProperty('--tn-y', y + 'px');
      el.style.setProperty('--tn-r', (far * 2) + 'px');
      play(el, 'tn-rippling');
    }, { passive: true });
  }

  /* ── 7 · 右へすべらせて確定（.tn-swipe） ──────────────────
     TN.swipe('sw', onDone, { label: 'すべらせて削除', at: 0.85 })
     at … どこまで引いたら確定にするか（0〜1）。届かなければばねで戻る。
     戻り値の reset() で最初の状態に戻せる。
     離した時の勢いも見る（apple-design・2026-12-17）：その速さのまま進んだら止まる所を
     iPhone のスクロールと同じ式で予測し、そこが at を越えていれば確定。止めてから離したら勢いは0。
     両端では止めずにゴムのように伸びる（越えた量に応じて、だんだん重くなる）。 */
  var ARROW = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" ' +
              'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
              '<path d="M5 12h14M13 6l6 6-6 6"/></svg>';
  function swipe(target, onDone, opt) {
    var el = typeof target === 'string' ? document.getElementById(target) : target;
    if (!el) return null;
    var o = opt || {};
    var at = o.at || 0.85;
    el.classList.remove('tn-done', 'tn-dragging');   // 前に確定した要素に呼び直しても、最初の状態から始める
    el.innerHTML = '<div class="tn-swipe-fill"></div><span class="tn-swipe-label"></span>' +
                   '<button type="button" class="tn-swipe-knob">' + ARROW + '</button>';
    var fill = el.querySelector('.tn-swipe-fill');
    var knob = el.querySelector('.tn-swipe-knob');
    el.querySelector('.tn-swipe-label').textContent = o.label || 'すべらせて確定';
    knob.setAttribute('aria-label', (o.label || 'すべらせて確定') + '（Enterでも確定）');
    // 中身は作り直す（もとの子要素は消える）。同じ要素に2回呼んだら、新しい reset() だけが効く

    var startX = 0, dx = 0, max = 0, done = false, pid = null, hist = [];
    // 端を越えた分：引くほど重くなる（Apple の rubber band の式。c=0.55）
    function rubber(over, dim) { return (over * dim * 0.55) / (dim + 0.55 * Math.abs(over)); }
    // 離した速さ（px/秒）から、そのまま減速して止まるまでに進む距離（減速率 0.99）
    function project(v) { return (v / 1000) * 0.99 / (1 - 0.99); }
    function measure() { max = Math.max(0, el.clientWidth - 52); }
    function draw(v) {
      knob.style.transform = 'translateX(' + v + 'px)';
      fill.style.width = (v + 52) + 'px';
      fill.style.opacity = Math.max(0, Math.min(1, v / 40));   // 止まっている間は塗りを見せない（つまみが青い輪に見える）
    }
    function finish() {
      if (done) return;
      done = true; pid = null; measure();
      el.classList.remove('tn-dragging'); el.classList.add('tn-done');
      knob.setAttribute('aria-disabled', 'true');
      draw(max);
      if (typeof onDone === 'function') onDone(el);
    }
    function springBack() {
      pid = null; el.classList.remove('tn-dragging'); draw(0);
    }
    knob.addEventListener('pointerdown', function (e) {
      // 追うのは最初の1本の指（左ボタン）だけ。2本目の指や右クリックは無視
      if (done || pid !== null || !e.isPrimary || e.button !== 0) return;
      pid = e.pointerId; startX = e.clientX; dx = 0; measure();
      hist = [{ t: e.timeStamp, x: e.clientX }];
      el.classList.add('tn-dragging');
      try { knob.setPointerCapture(pid); } catch (err) {}
    });
    knob.addEventListener('pointermove', function (e) {
      if (e.pointerId !== pid) return;
      var raw = e.clientX - startX;
      // 枠は overflow:hidden で、つまみと枠のすき間は4px。伸びるのはその内側まで（式の上限は dim そのもの＝dim 4 で最大4px）
      dx = raw < 0 ? rubber(raw, 4) : raw > max ? max + rubber(raw - max, 4) : raw;
      draw(dx);
      hist.push({ t: e.timeStamp, x: e.clientX });
      if (hist.length > 6) hist.shift();
    });
    knob.addEventListener('pointerup', function (e) {
      if (e.pointerId !== pid) return;
      var a = hist[0], b = hist[hist.length - 1], v = 0;
      if (b.t > a.t && e.timeStamp - b.t < 80) v = (b.x - a.x) / ((b.t - a.t) / 1000);
      var land = dx + (v > 0 ? project(v) : 0);   // 右向きの勢いだけ足す
      if (max > 0 && land >= max * at) finish(); else springBack();
    });
    // 取り消し（iOS の画面端スワイプ・通知の引き下ろしなど）は、どこまで引いていても確定しない
    knob.addEventListener('pointercancel', function (e) { if (e.pointerId === pid) springBack(); });
    knob.addEventListener('lostpointercapture', function (e) { if (e.pointerId === pid) springBack(); });
    // キーボード（Enter / Space）と VoiceOver のダブルタップは click(detail 0) で届く。
    // 指やマウスで押したときの click(detail 1以上) は、引いていないので確定させない
    knob.addEventListener('click', function (e) {
      if (done || e.detail !== 0) return;
      finish();
    });
    // 確定したあとに画面の幅が変わっても、つまみは右端に付いたまま
    if (global.ResizeObserver) {
      new ResizeObserver(function () { if (done) { measure(); draw(max); } }).observe(el);
    }
    function reset() {
      done = false; pid = null;
      el.classList.remove('tn-done', 'tn-dragging');
      knob.removeAttribute('aria-disabled');
      draw(0);
    }
    return { reset: reset };
  }

  global.TN = global.TN || {};
  global.TN.play = play;
  global.TN.stagger = stagger;
  global.TN.closeSheet = closeSheet;
  global.TN.swipe = swipe;
  global.TN.rnd = rnd;
  global.TN.rndIn = rndIn;
  global.TN.pick = pick;
  global.TN.shuffle = shuffle;
  global.TN.reveal = reveal;
  global.TN.reduced = reduced;
})(typeof window !== 'undefined' ? window : globalThis);
