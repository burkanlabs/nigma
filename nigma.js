/* Nigma: the agent draws, the user looks. No build step, no dependency.
 *
 * Canvas model:
 * - #world holds the frames at their true size and gets ONE transform
 *   (translate + scale). The browser compositor is the tile renderer.
 * - While the camera moves, #world keeps its layer (will-change), so a pan or a
 *   zoom step only moves pixels. 140 ms after the last step the layer is
 *   released and the browser draws all text again at the new scale: crisp.
 * - Titles, edges, the size label and comment pins are in #over in screen
 *   pixels. A pan moves one element; only a zoom step moves each of them.
 * - Each frame is a sandboxed iframe: no scripts, no forms, no network (CSP), cleaned by the parser first.
 */
(() => {
  'use strict';

  const S = window.sadeem || null;
  const $ = (id) => document.getElementById(id);
  const app = $('app'), canvas = $('canvas'), world = $('world'), over = $('over');
  const overIn = document.createElement('div');
  overIn.style.cssText = 'position:absolute;left:0;top:0;width:0;height:0';
  over.append(overIn);
  const selSize = document.createElement('span');
  const selbox = document.createElement('div');
  selbox.id = 'selbox';
  selbox.append(selSize);
  overIn.append(selbox);

  const Z_MIN = 0.02, Z_MAX = 32;
  const STEPS = [0.02, 0.05, 0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 4, 8, 16, 32];
  const FRAME_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";
  const params = new URLSearchParams(location.search);

  let index = { docs: [], formats: [] };
  let docId = null, pageId = null, shownKey = null;
  let sel = null, tool = 'move';
  let openId = null, draft = null, showResolved = false;
  const frames = new Map();   // frame id -> { meta, box, tag, shown, loading }
  const sources = new Map();  // hash -> Promise<string>
  const cam = { x: 0, y: 0, z: 1 };
  let vw = 0, vh = 0, lastZ = 0, raf = 0, moving = false, settleT = 0, needFit = false;
  let pendingOps = [];

  // ---------- small helpers ----------

  function h(tag, props, ...kids) {
    const n = document.createElement(tag);
    for (const k in props || {}) {
      if (k === 'class') n.className = props[k];
      else if (k in n && k !== 'title') n[k] = props[k];
      else if (props[k] != null) n.setAttribute(k, props[k]);
    }
    n.append(...kids.filter((x) => x != null));
    return n;
  }
  function icon(d) {
    const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    s.setAttribute('viewBox', '0 0 16 16');
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    p.setAttribute('d', d);
    s.append(p);
    return s;
  }
  const I = {
    frame: 'M5 2.5v11M11 2.5v11M2.5 5h11M2.5 11h11',
    check: 'm3.5 8.5 3 3 6-7',
    trash: 'M3 4.5h10M6.5 4.500V3h3v1.500M4.500 4.500l.5 8.500h6l.5-8.500',
    close: 'm4 4 8 8M12 4l-8 8',
    send: 'M8 12.500v-9M4.500 7 8 3.500 11.500 7',
    undo: 'M4 6.500h5a3 3 0 0 1 0 6H6M4 6.500l2.500-2.500M4 6.500 6.500 9',
  };
  const store = {
    get(k) { try { return JSON.parse(sessionStorage.getItem('nigma.' + k)); } catch { return null; } },
    set(k, v) { try { sessionStorage.setItem('nigma.' + k, JSON.stringify(v)); } catch { /* no storage in this frame */ } },
  };
  const clampZ = (z) => Math.min(Z_MAX, Math.max(Z_MIN, z));
  const narrow = () => window.innerWidth <= 720;
  const doc = () => index.docs.find((d) => d.id === docId) || null;
  const page = () => { const d = doc(); return d ? d.pages.find((p) => p.id === pageId) || null : null; };
  const rid = () => Math.random().toString(36).slice(2, 10);

  function ago(iso) {
    const t = Date.parse(iso);
    if (!t) return '';
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 60) return 'now';
    if (s < 3600) return Math.floor(s / 60) + 'm';
    if (s < 86400) return Math.floor(s / 3600) + 'h';
    return Math.floor(s / 86400) + 'd';
  }

  function toast(text, opts = {}) {
    const n = h('div', { class: 'toast' }, h('span', {}, text));
    if (opts.link) n.append(h('a', { href: opts.link, download: opts.name || '', target: '_blank', rel: 'noopener' }, 'Download'));
    $('toasts').append(n);
    const close = () => n.remove();
    if (!opts.keep) setTimeout(close, opts.ms || 3200);
    return { close, el: n };
  }

  // ---------- camera ----------

  function schedule() { if (!raf) raf = requestAnimationFrame(applyCam); }

  function applyCam() {
    raf = 0;
    const { x, y, z } = cam;
    if (!moving) { moving = true; world.classList.add('moving'); }
    world.style.transform = `translate(${x}px,${y}px) scale(${z})`;
    overIn.style.transform = `translate(${x}px,${y}px)`;
    if (z !== lastZ) {
      lastZ = z;
      layoutOver();
      $('zoom-text').textContent = Math.round(z * 100) + '%';
    }
    placePop();
    clearTimeout(settleT);
    settleT = setTimeout(settle, 140);
  }

  function settle() {
    // Whole device pixels at rest, then let the browser draw at the true scale.
    const dpr = window.devicePixelRatio || 1;
    cam.x = Math.round(cam.x * dpr) / dpr;
    cam.y = Math.round(cam.y * dpr) / dpr;
    world.style.transform = `translate(${cam.x}px,${cam.y}px) scale(${cam.z})`;
    overIn.style.transform = `translate(${cam.x}px,${cam.y}px)`;
    moving = false;
    world.classList.remove('moving');
    mountVisible();
    if (shownKey) store.set('cam.' + shownKey, cam);
  }

  function zoomAt(sx, sy, factor) {
    const z = clampZ(cam.z * factor), k = z / cam.z;
    cam.x = sx - (sx - cam.x) * k;
    cam.y = sy - (sy - cam.y) * k;
    cam.z = z;
    schedule();
  }

  let fly = 0;
  function stopFly() { if (fly) { cancelAnimationFrame(fly); fly = 0; } glide = null; }
  function flyTo(t, ms = 220) {
    stopFly();
    if (!ms || !vw) { Object.assign(cam, t); schedule(); return; }
    const s = { ...cam }, t0 = performance.now();
    const c0 = { x: (vw / 2 - s.x) / s.z, y: (vh / 2 - s.y) / s.z };
    const c1 = { x: (vw / 2 - t.x) / t.z, y: (vh / 2 - t.y) / t.z };
    const step = (now) => {
      const u = Math.min(1, (now - t0) / ms), e = 1 - Math.pow(1 - u, 3);
      const z = s.z * Math.pow(t.z / s.z, e);
      cam.z = z;
      cam.x = vw / 2 - (c0.x + (c1.x - c0.x) * e) * z;
      cam.y = vh / 2 - (c0.y + (c1.y - c0.y) * e) * z;
      if (u >= 1) { Object.assign(cam, t); fly = 0; } else fly = requestAnimationFrame(step);
      schedule();
    };
    fly = requestAnimationFrame(step);
  }

  function rectCam(r, maxZ) {
    const px = narrow() ? 16 : 40, pt = narrow() ? 78 : 72, pb = narrow() ? 112 : 98;
    const aw = Math.max(40, vw - 2 * px), ah = Math.max(40, vh - pt - pb);
    const z = clampZ(Math.min(aw / r.w, ah / r.h, maxZ));
    return { z, x: px + (aw - r.w * z) / 2 - r.x * z, y: pt + (ah - r.h * z) / 2 - r.y * z };
  }
  function bounds() {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const f of frames.values()) {
      const m = f.meta;
      x0 = Math.min(x0, m.x); y0 = Math.min(y0, m.y); x1 = Math.max(x1, m.x + m.w); y1 = Math.max(y1, m.y + m.h);
    }
    return x0 === Infinity ? null : { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
  }
  function fitAll(ms) { const b = bounds(); if (b) flyTo(rectCam(b, 1), ms); }
  function fitFrame(id, ms, maxZ = 1) { const f = frames.get(id); if (f) flyTo(rectCam(f.meta, maxZ), ms); }
  function zoomStep(dir) {
    const z = cam.z;
    const next = dir > 0 ? STEPS.find((s) => s > z * 1.01) || Z_MAX : [...STEPS].reverse().find((s) => s < z * 0.99) || Z_MIN;
    const k = next / z;
    flyTo({ z: next, x: vw / 2 - (vw / 2 - cam.x) * k, y: vh / 2 - (vh / 2 - cam.y) * k }, 160);
  }
  function zoomTo(z) {
    const k = z / cam.z;
    flyTo({ z, x: vw / 2 - (vw / 2 - cam.x) * k, y: vh / 2 - (vh / 2 - cam.y) * k }, 160);
  }

  // ---------- frames ----------

  const parser = new DOMParser();
  function buildDoc(text, kind) {
    if (kind === 'svg') {
      text = '<!doctype html><html><head><style>html,body{margin:0;height:100%}svg{display:block;width:100%;height:100%}</style></head><body>'
        + text.replace(/^\s*<\?xml[^>]*\?>/, '').replace(/<!DOCTYPE[^>]*>/i, '') + '</body></html>';
    }
    // A frame is not trusted. The parser runs nothing; the iframe sandbox and the CSP do the rest.
    const d = parser.parseFromString(text, 'text/html');
    d.querySelectorAll('script,link,base,iframe,frame,object,embed,meta[http-equiv]').forEach((n) => n.remove());
    const meta = d.createElement('meta');
    meta.httpEquiv = 'Content-Security-Policy';
    meta.content = FRAME_CSP;
    const style = d.createElement('style');
    style.textContent = 'html{overflow:hidden!important}';
    d.head.prepend(meta, style);
    return '<!doctype html>' + d.documentElement.outerHTML;
  }

  function source(meta) {
    let p = sources.get(meta.hash);
    if (!p) {
      p = fetch(meta.src).then((r) => { if (!r.ok) throw new Error('frame ' + r.status); return r.text(); });
      p.catch(() => sources.delete(meta.hash));
      sources.set(meta.hash, p);
      if (sources.size > 600) sources.delete(sources.keys().next().value);
    }
    return p;
  }

  async function loadFrame(f) {
    const hash = f.meta.hash, kind = f.meta.kind;
    f.loading = hash;
    let text;
    try { text = await source(f.meta); } catch { f.loading = null; return; }
    if (frames.get(f.meta.id) !== f || f.meta.hash !== hash) return;
    const ifr = document.createElement('iframe');
    // Empty sandbox: no scripts, no forms, an origin of its own, and in Chrome a process of its own.
    ifr.setAttribute('sandbox', '');
    ifr.setAttribute('scrolling', 'no');
    ifr.setAttribute('aria-hidden', 'true');
    ifr.tabIndex = -1;
    ifr.addEventListener('load', () => {
      // The new picture is below the old one. Take the old one away when the new one is drawn: no flicker.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        while (ifr.nextSibling) ifr.nextSibling.remove();
      }));
    }, { once: true });
    ifr.srcdoc = buildDoc(text, kind);
    f.box.prepend(ifr);
    f.shown = hash;
    f.loading = null;
  }

  function mountVisible() {
    if (!vw) return;
    const z = cam.z, mx = vw, my = vh;
    for (const f of frames.values()) {
      if (f.shown === f.meta.hash || f.loading === f.meta.hash) continue;
      const m = f.meta;
      const x0 = m.x * z + cam.x, y0 = m.y * z + cam.y;
      if (x0 < vw + mx && x0 + m.w * z > -mx && y0 < vh + my && y0 + m.h * z > -my) loadFrame(f);
    }
  }

  function placeFrame(f) {
    const m = f.meta;
    f.box.style.cssText = `left:${m.x}px;top:${m.y}px;width:${m.w}px;height:${m.h}px`;
    if (f.tag.textContent !== m.name) { f.tag.textContent = m.name; f.tw = 0; }
  }

  /* A zoom step moves each title. Its width changes only while the frame is narrower than the text. */
  function layoutOver() {
    const z = cam.z;
    for (const f of frames.values()) {
      const m = f.meta, w = m.w * z, tiny = w < 44;
      if (tiny !== f.tiny) { f.tiny = tiny; f.tag.classList.toggle('tiny', tiny); }
      if (tiny) continue;
      f.tag.style.transform = `translate(${m.x * z}px,${m.y * z}px)`;
      if (!f.tw) f.tw = f.tag.scrollWidth + 1;
      const cut = w < f.tw;
      if (cut || f.cut) { f.tag.style.maxWidth = cut ? w + 'px' : ''; f.cut = cut; }
    }
    const sf = sel && frames.get(sel);
    selbox.style.display = sf ? 'block' : 'none';
    if (sf) {
      const m = sf.meta;
      selbox.style.transform = `translate(${m.x * z}px,${m.y * z}px)`;
      selbox.style.width = m.w * z + 'px';
      selbox.style.height = m.h * z + 'px';
    }
    for (const p of overIn.querySelectorAll('.pin')) {
      p.style.transform = `translate(${p._x * z}px,${p._y * z}px)`;
    }
  }

  function renderPage() {
    const d = doc(), p = page();
    const key = p ? d.id + '/' + p.id : null;
    if (key !== shownKey) {
      if (shownKey) store.set('cam.' + shownKey, cam);
      shownKey = key;
      world.replaceChildren();
      overIn.replaceChildren(selbox);
      frames.clear();
      sel = null; openId = null; draft = null;
      closePop();
      const saved = key && store.get('cam.' + key);
      stopFly();
      if (saved && saved.z) Object.assign(cam, saved); else needFit = true;
    }
    $('empty').hidden = !!p;
    const seen = new Set();
    for (const m of p ? p.frames : []) {
      seen.add(m.id);
      let f = frames.get(m.id);
      if (!f) {
        f = { meta: m, box: h('div', { class: 'frame' }), tag: h('div', { class: 'tag' }), tw: 0, tiny: false, cut: false, shown: null, loading: null };
        world.append(f.box);
        overIn.append(f.tag);
        frames.set(m.id, f);
      }
      f.meta = m;
      placeFrame(f);
      // A frame that is on the screen changes in place. One that was never shown waits for mountVisible.
      if (f.shown && f.shown !== m.hash && f.loading !== m.hash) loadFrame(f);
    }
    for (const [id, f] of frames) {
      if (!seen.has(id)) { f.box.remove(); f.tag.remove(); frames.delete(id); if (sel === id) sel = null; }
    }
    if (needFit && vw && frames.size) { needFit = false; const b = bounds(); Object.assign(cam, rectCam(b, 1)); }
    lastZ = 0;
    markSel();
    renderPins();
    applyCam();
    mountVisible();
  }

  function frameAt(sx, sy) {
    const z = cam.z, wx = (sx - cam.x) / z, wy = (sy - cam.y) / z, band = 24 / z;
    const list = [...frames.values()].reverse();
    return list.find((f) => { const m = f.meta; return wx >= m.x && wx <= m.x + m.w && wy >= m.y - band && wy <= m.y + m.h; }) || null;
  }

  function markSel() {
    for (const [id, f] of frames) f.tag.classList.toggle('sel', id === sel);
    const sf = sel && frames.get(sel);
    if (sf) selSize.textContent = `${sf.meta.w} × ${sf.meta.h}`;
    lastZ = 0;
    schedule();
    for (const r of $('frames').children) r.classList.toggle('sel', r.dataset.id === sel);
  }
  function select(id) { sel = id; markSel(); }

  function stepFrame(dir) {
    const list = (page() || { frames: [] }).frames;
    if (!list.length) return;
    let i = list.findIndex((m) => m.id === sel);
    i = i < 0 ? (dir > 0 ? 0 : list.length - 1) : (i + dir + list.length) % list.length;
    select(list[i].id);
    fitFrame(sel, 240);
  }

  // ---------- side panel ----------

  function renderSide() {
    const d = doc(), p = page();
    $('doc-name').textContent = d ? d.name : 'Nigma';
    $('page-name').textContent = p ? p.name : 'Nigma';
    $('pages').replaceChildren(...(d ? d.pages : []).map((pg) => {
      const b = h('button', { class: 'row' + (pg.id === pageId ? ' on' : '') }, h('span', {}, pg.name), h('small', {}, String(pg.frames.length)));
      b.onclick = () => { setPage(pg.id); if (narrow()) setSide(false); };
      return b;
    }));
    $('frames').replaceChildren(...(p ? p.frames : []).map((m) => {
      const b = h('button', { class: 'row' }, icon(I.frame), h('span', {}, m.name));
      b.dataset.id = m.id;
      b.onclick = () => { select(m.id); fitFrame(m.id, 240); if (narrow()) setSide(false); };
      return b;
    }));
    markSel();
  }

  function setSide(on) {
    app.classList.toggle('side-off', !on);
    if (!narrow()) store.set('side', on);
  }

  function setPage(id) {
    if (id === pageId) return;
    pageId = id;
    store.set('at', { doc: docId, page: pageId });
    renderSide(); renderPage(); renderThreads();
  }
  function setDoc(id) {
    if (id === docId) return;
    docId = id;
    const d = doc();
    pageId = d && d.pages[0] ? d.pages[0].id : null;
    store.set('at', { doc: docId, page: pageId });
    renderSide(); renderPage(); renderThreads();
  }

  // ---------- menus ----------

  const menu = $('menu');
  function closeMenu() { menu.hidden = true; menu.replaceChildren(); }
  function openMenu(anchor, items) {
    menu.replaceChildren(...items.map((it) => {
      if (it === '-') return h('hr');
      if (it.head) return h('div', { class: 'label' }, it.head);
      const b = h('button', { class: it.on ? 'on' : '', disabled: !!it.disabled, role: 'menuitem' }, h('span', {}, it.label), it.kbd ? h('kbd', {}, it.kbd) : null, it.small ? h('small', {}, it.small) : null);
      b.onclick = () => { closeMenu(); it.run(); canvas.focus(); };
      return b;
    }));
    menu.hidden = false;
    const a = anchor.getBoundingClientRect(), mw = menu.offsetWidth, mh = menu.offsetHeight;
    menu.style.left = Math.max(8, Math.min(a.left, window.innerWidth - mw - 8)) + 'px';
    menu.style.top = Math.max(8, Math.min(a.bottom + 6, window.innerHeight - mh - 8)) + 'px';
  }
  window.addEventListener('pointerdown', (e) => { if (!menu.hidden && !menu.contains(e.target)) closeMenu(); }, true);

  const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘' : 'Ctrl ';
  $('zoom-btn').onclick = (e) => {
    if (!menu.hidden) return closeMenu();
    openMenu(e.currentTarget, [
      { label: 'Zoom in', kbd: mod + '+', run: () => zoomStep(1) },
      { label: 'Zoom out', kbd: mod + '-', run: () => zoomStep(-1) },
      { label: 'Zoom to fit', kbd: '⇧1', run: () => fitAll(220) },
      { label: 'Zoom to selection', kbd: '⇧2', disabled: !sel, run: () => fitFrame(sel, 220, 4) },
      '-',
      { label: '50%', run: () => zoomTo(0.5) },
      { label: '100%', kbd: mod + '0', run: () => zoomTo(1) },
      { label: '200%', run: () => zoomTo(2) },
    ]);
  };
  $('doc-btn').onclick = (e) => {
    if (!menu.hidden) return closeMenu();
    openMenu(e.currentTarget, index.docs.length
      ? index.docs.map((d) => ({ label: d.name, on: d.id === docId, small: d.sample ? '' : d.path.replace(/\/nigma$/, '').replace(/^.*\/(?=[^/]+\/[^/]+$)/, ''), run: () => setDoc(d.id) }))
      : [{ label: 'No designs', disabled: true, run() {} }]);
  };

  // ---------- export ----------

  const exportsOpen = new Map();
  $('export-btn').onclick = (e) => {
    if (!menu.hidden) return closeMenu();
    const p = page(), f = sel && frames.get(sel);
    const fm = index.formats || [];
    const items = [];
    const add = (frame, list) => list.filter((x) => fm.includes(x)).forEach((x) => items.push({ label: x.toUpperCase(), run: () => runExport(frame, x) }));
    if (f) {
      items.push({ head: f.meta.name });
      add(f.meta.id, ['png', 'pdf', f.meta.kind === 'svg' ? 'svg' : 'html']);
      items.push('-');
    }
    items.push({ head: p ? p.name : 'Page' });
    add(null, ['png', 'pdf', 'html']);
    if (!p || !S || !fm.length) items.splice(0, items.length, { label: 'Not available', disabled: true, run() {} });
    openMenu(e.currentTarget, items);
  };
  function runExport(frame, format) {
    const id = rid(), t = toast('Exporting…', { keep: true });
    const timer = setTimeout(() => { if (exportsOpen.delete(id)) { t.close(); toast('Export failed'); } }, 60000);
    exportsOpen.set(id, { t, timer });
    S.pub('nigma.export', { to: index.instance, id, doc: docId, page: pageId, frame, format }).catch(() => {});
  }
  function onExported(d) {
    const e = d && exportsOpen.get(d.id);
    if (!e) return;
    exportsOpen.delete(d.id);
    clearTimeout(e.timer);
    e.t.close();
    if (!d.ok) return toast(d.error ? 'Export failed: ' + d.error : 'Export failed', { ms: 6000 });
    const t = toast('nigma/exports/' + d.name, { link: d.url, name: d.name, ms: 15000 });
    t.el.title = d.path || '';
  }

  // ---------- comments ----------

  function comments() { const d = doc(); return d ? d.comments : []; }
  function numberOf(id) { return comments().findIndex((c) => c.id === id) + 1; }

  function pinWorld(c) {
    if (!c.frame) return { x: c.x, y: c.y };
    const f = frames.get(c.frame);
    return f ? { x: f.meta.x + c.x, y: f.meta.y + c.y } : null;
  }

  function renderPins() {
    for (const p of overIn.querySelectorAll('.pin')) p.remove();
    const z = cam.z;
    const put = (w, cls, text, id) => {
      const p = h('div', { class: 'pin ' + cls }, h('i', {}, text));
      p._x = w.x; p._y = w.y; p.dataset.id = id || '';
      p.style.transform = `translate(${w.x * z}px,${w.y * z}px)`;
      overIn.append(p);
    };
    comments().forEach((c, i) => {
      if (c.page !== pageId || (c.resolved && !showResolved && c.id !== openId)) return;
      const w = pinWorld(c);
      if (w) put(w, (c.resolved ? 'resolved ' : '') + (c.id === openId ? 'open' : ''), String(i + 1), c.id);
    });
    if (draft) put(draft.w, 'draft', '+', '');
    const open = comments().filter((c) => !c.resolved).length;
    $('threads-count').textContent = open ? String(open) : '';
  }

  let pop = null;
  function closePop() { if (pop) { pop.el.remove(); pop = null; } }
  function placePop() {
    if (!pop) return;
    const sx = pop.w.x * cam.z + cam.x, sy = pop.w.y * cam.z + cam.y;
    const pw = pop.el.offsetWidth, ph = pop.el.offsetHeight;
    let x = sx + 38, y = sy - 30;
    if (narrow()) { x = (vw - pw) / 2; y = sy + 12; if (y + ph > vh - 8) y = sy - ph - 40; }
    else if (x + pw > vw - 8) x = sx - pw - 10;
    x = Math.max(8, Math.min(x, vw - pw - 8));
    y = Math.max(8, Math.min(y, vh - ph - 8));
    pop.el.style.transform = `translate(${Math.round(x)}px,${Math.round(y)}px)`;
  }

  function composer(placeholder, submit) {
    const ta = h('textarea', { name: 'comment', rows: 1, placeholder, maxLength: 4000 });
    const send = h('button', { class: 'send', disabled: true, title: 'Send' }, icon(I.send));
    const go = () => { const v = ta.value.trim(); if (v) { ta.value = ''; ta.style.height = ''; send.disabled = true; submit(v); } };
    ta.addEventListener('input', () => {
      send.disabled = !ta.value.trim();
      ta.style.height = 'auto';
      ta.style.height = Math.min(120, ta.scrollHeight + 2) + 'px';
      placePop();
    });
    ta.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); go(); }
      if (e.key === 'Escape') { e.preventDefault(); closeThread(); canvas.focus(); }
    });
    send.onclick = go;
    return { el: h('div', { class: 'compose' }, ta, send), ta };
  }

  function msgNodes(c) {
    return c.messages.map((m) => h('div', { class: 'msg ' + (m.from === 'agent' ? 'agent' : 'user') },
      h('b', {}, m.from === 'agent' ? 'Agent' : 'You'), h('time', {}, ago(m.at)), h('p', {}, m.text)));
  }

  function startDraft(sx, sy) {
    closeThread();
    const f = frameAt(sx, sy), wx = (sx - cam.x) / cam.z, wy = (sy - cam.y) / cam.z;
    const inFrame = f && wy >= f.meta.y;
    draft = { w: { x: wx, y: wy }, frame: inFrame ? f.meta.id : null, x: Math.round(inFrame ? wx - f.meta.x : wx), y: Math.round(inFrame ? wy - f.meta.y : wy) };
    const c = composer('Comment', (text) => {
      const dr = draft;
      draft = null; closePop();
      sendOp({ op: 'add', doc: docId, id: 'c' + rid(), page: pageId, frame: dr.frame, x: dr.x, y: dr.y, text });
    });
    pop = { el: h('div', { class: 'pop' }, c.el), w: draft.w };
    over.append(pop.el);
    renderPins(); placePop();
    c.ta.focus({ preventScroll: true });
  }

  function openThread(id, jump) {
    const c = comments().find((x) => x.id === id);
    if (!c) return;
    if (c.page !== pageId) setPage(c.page);
    closeThread();
    openId = id;
    const w = pinWorld(c);
    renderPins(); renderThreads();
    if (!w) return;
    const f = c.frame && frames.get(c.frame);
    const msgs = h('div', { class: 'msgs' }, ...msgNodes(c));
    const resolve = h('button', { class: 'icon-btn', title: c.resolved ? 'Reopen' : 'Resolve' }, icon(c.resolved ? I.undo : I.check));
    resolve.onclick = () => { sendOp({ op: c.resolved ? 'reopen' : 'resolve', doc: docId, id }); closeThread(); };
    const del = h('button', { class: 'icon-btn', title: 'Delete' }, icon(I.trash));
    del.onclick = () => { closeThread(); sendOp({ op: 'delete', doc: docId, id }); };
    const x = h('button', { class: 'icon-btn', title: 'Close' }, icon(I.close));
    x.onclick = () => closeThread();
    const comp = composer('Reply', (text) => sendOp({ op: 'reply', doc: docId, id, text }));
    pop = { el: h('div', { class: 'pop' }, h('div', { class: 'pop-head' }, h('span', {}, `#${numberOf(id)}${f ? ' · ' + f.meta.name : ''}`), resolve, del, x), msgs, comp.el), w, id, msgs };
    over.append(pop.el);
    placePop();
    msgs.scrollTop = msgs.scrollHeight;
    if (jump) {
      const sx = w.x * cam.z + cam.x, sy = w.y * cam.z + cam.y;
      if (sx < 40 || sx > vw - 320 || sy < 80 || sy > vh - 200) flyTo({ z: cam.z, x: vw * 0.4 - w.x * cam.z, y: vh * 0.4 - w.y * cam.z }, 240);
    }
  }
  function closeThread() {
    const had = openId || draft;
    openId = null; draft = null;
    closePop();
    if (had) { renderPins(); renderThreads(); }
  }

  /* A change shows at once. The worker writes it to comments.json; the next index confirms it. */
  function applyOp(d, op) {
    const list = d.comments, c = list.find((x) => x.id === op.id);
    const msg = { from: 'user', text: op.text, at: op.at };
    if (op.op === 'add' && !c) list.push({ id: op.id, page: op.page, frame: op.frame, x: op.x, y: op.y, resolved: false, messages: [msg] });
    else if (op.op === 'reply' && c && !c.messages.some((m) => m.from === 'user' && m.text === op.text && Math.abs(Date.parse(m.at) - Date.parse(op.at)) < 60000)) { c.messages.push(msg); c.resolved = false; }
    else if (op.op === 'resolve' && c) c.resolved = true;
    else if (op.op === 'reopen' && c) c.resolved = false;
    else if (op.op === 'delete' && c) list.splice(list.indexOf(c), 1);
  }
  function sendOp(op) {
    op.at = new Date().toISOString();
    op.until = Date.now() + 4000;
    pendingOps.push(op);
    const d = doc();
    if (d) applyOp(d, op);
    renderPins(); renderThreads(); refreshPop();
    if (S) S.pub('nigma.comment', { to: index.instance, op: op.op, doc: op.doc, id: op.id, page: op.page, frame: op.frame, x: op.x, y: op.y, text: op.text }).catch(() => toast('Not sent'));
  }
  function refreshPop() {
    if (!pop || !pop.id) return;
    const c = comments().find((x) => x.id === pop.id);
    if (!c) return closeThread();
    const end = pop.msgs.scrollTop + pop.msgs.clientHeight >= pop.msgs.scrollHeight - 4;
    pop.msgs.replaceChildren(...msgNodes(c));
    if (end) pop.msgs.scrollTop = pop.msgs.scrollHeight;
    const w = pinWorld(c);
    if (w) pop.w = w;
    placePop();
  }

  function renderThreads() {
    const d = doc(), list = comments().filter((c) => showResolved || !c.resolved);
    const open = comments().filter((c) => !c.resolved).length;
    $('threads-btn').classList.toggle('on', !$('threads').hidden);
    $('resolved-btn').setAttribute('aria-pressed', String(showResolved));
    $('tell-row').hidden = !(d && open && S);
    $('tell-btn').hidden = !(d && d.session);
    $('tell-none').hidden = !!(d && d.session);
    $('comments-error').hidden = !(d && d.comments_error);
    if ($('threads').hidden) return;
    if (!list.length) return $('thread-list').replaceChildren(h('div', { class: 'none' }, 'No comments'));
    $('thread-list').replaceChildren(...list.map((c) => {
      const pg = d.pages.find((p) => p.id === c.page), fr = pg && pg.frames.find((m) => m.id === c.frame);
      const last = c.messages[c.messages.length - 1];
      const b = h('button', { class: 'thread' + (c.resolved ? ' resolved' : '') + (c.id === openId ? ' open' : '') },
        h('div', { class: 'thread-top' }, h('i', {}, String(numberOf(c.id))), h('span', {}, fr ? fr.name : pg ? pg.name : ''), h('time', {}, (c.messages.length > 1 ? c.messages.length + ' · ' : '') + ago(last.at))),
        h('p', {}, c.messages[0].text));
      b.onclick = () => { if (narrow()) setThreads(false); openThread(c.id, true); };
      return b;
    }));
  }
  function setThreads(on) {
    $('threads').hidden = !on;
    renderThreads();
  }
  $('threads-btn').onclick = () => setThreads($('threads').hidden);
  $('threads-close').onclick = () => setThreads(false);
  $('resolved-btn').onclick = () => { showResolved = !showResolved; renderThreads(); renderPins(); };
  $('tell-btn').onclick = () => {
    $('tell-btn').disabled = true;
    setTimeout(() => { $('tell-btn').disabled = false; }, 4000);
    S.pub('nigma.tell', { to: index.instance, doc: docId }).catch(() => toast('Not sent'));
  };

  // ---------- tools and keys ----------

  function setTool(t) {
    tool = t;
    for (const b of document.querySelectorAll('[data-tool]')) b.classList.toggle('on', b.dataset.tool === t);
    canvas.classList.toggle('commenting', t === 'comment');
    if (t !== 'comment' && draft) closeThread();
  }
  for (const b of document.querySelectorAll('[data-tool]')) b.onclick = () => { setTool(b.dataset.tool); canvas.focus(); };
  $('prev-btn').onclick = () => stepFrame(-1);
  $('next-btn').onclick = () => stepFrame(1);
  $('fit-btn').onclick = () => fitAll(220);
  $('side-close').onclick = () => setSide(false);
  $('side-open').onclick = () => setSide(narrow() ? app.classList.contains('side-off') : true);
  $('scrim').onclick = () => setSide(false);

  let space = false;
  window.addEventListener('keydown', (e) => {
    const t = e.target;
    if (t && (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT')) return;
    const cmd = e.ctrlKey || e.metaKey;
    let used = true;
    if (e.code === 'Space') { space = true; canvas.classList.add('grab'); }
    else if (e.key === 'Escape') {
      if (!menu.hidden) closeMenu();
      else if (openId || draft) closeThread();
      else if (tool !== 'move') setTool('move');
      else select(null);
    }
    else if (e.shiftKey && e.code === 'Digit1') fitAll(220);
    else if (e.shiftKey && e.code === 'Digit2') { if (sel) fitFrame(sel, 220, 4); }
    else if ((cmd || e.shiftKey) && e.code === 'Digit0') zoomTo(1);
    else if (e.code === 'Equal' || e.code === 'NumpadAdd') zoomStep(1);
    else if (e.code === 'Minus' || e.code === 'NumpadSubtract') zoomStep(-1);
    else if (cmd || e.altKey) used = false;
    else if (e.code === 'KeyN') stepFrame(e.shiftKey ? -1 : 1);
    else if (e.key === 'ArrowRight' || e.key === 'ArrowDown') stepFrame(1);
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') stepFrame(-1);
    else if (e.code === 'KeyC') setTool('comment');
    else if (e.code === 'KeyV') setTool('move');
    else if (e.key === 'PageDown' || e.key === 'PageUp') {
      const d = doc();
      if (d && d.pages.length) {
        const i = d.pages.findIndex((p) => p.id === pageId), n = d.pages.length;
        setPage(d.pages[(i + (e.key === 'PageDown' ? 1 : -1) + n) % n].id);
      }
    }
    else used = false;
    if (used) e.preventDefault();
  });
  window.addEventListener('keyup', (e) => { if (e.code === 'Space') { space = false; canvas.classList.remove('grab'); } });
  window.addEventListener('blur', () => { space = false; canvas.classList.remove('grab'); });

  // ---------- pointer, wheel, touch ----------

  let rect = { left: 0, top: 0 };
  const at = (e) => ({ x: e.clientX - rect.left, y: e.clientY - rect.top });
  const pts = new Map();
  let drag = null, pinch = null, lastTap = null, glide = null;

  canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    stopFly();
    const p = at(e);
    let dx = e.deltaX, dy = e.deltaY;
    if (e.deltaMode === 1) { dx *= 16; dy *= 16; } else if (e.deltaMode === 2) { dx *= vw; dy *= vh; }
    if (e.ctrlKey || e.metaKey) {
      zoomAt(p.x, p.y, Math.exp(-Math.max(-40, Math.min(40, dy)) * 0.01));
    } else {
      if (e.shiftKey && !dx) { dx = dy; dy = 0; }
      cam.x -= dx; cam.y -= dy;
      schedule();
    }
  }, { passive: false });
  // The browser must not zoom the page of the plugin.
  window.addEventListener('wheel', (e) => { if (e.ctrlKey || e.metaKey) e.preventDefault(); }, { passive: false });
  // Safari on a Mac sends gesture events for a trackpad pinch.
  let gz = 1;
  canvas.addEventListener('gesturestart', (e) => { e.preventDefault(); gz = cam.z; });
  canvas.addEventListener('gesturechange', (e) => {
    e.preventDefault();
    if (pts.size) return;
    const p = at(e);
    zoomAt(p.x, p.y, (gz * e.scale) / cam.z);
  });

  canvas.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.pop')) return;
    if (e.button === 2) return;
    stopFly();
    canvas.focus({ preventScroll: true });
    rect = canvas.getBoundingClientRect();
    try { canvas.setPointerCapture(e.pointerId); } catch { /* the pointer is gone */ }
    const p = at(e);
    pts.set(e.pointerId, p);
    if (pts.size === 1) {
      drag = { id: e.pointerId, x: p.x, y: p.y, moved: false, button: e.button, touch: e.pointerType === 'touch', pin: e.target.closest('.pin'), trail: [] };
      if (e.button === 1) e.preventDefault();
    } else if (pts.size === 2) {
      const [a, b] = [...pts.values()];
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y) || 1, mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
      if (drag) drag.moved = true;
    }
  });

  canvas.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId)) return;
    const p = at(e), prev = pts.get(e.pointerId);
    pts.set(e.pointerId, p);
    if (pts.size >= 2 && pinch) {
      const [a, b] = [...pts.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y) || 1, mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      cam.x += mx - pinch.mx; cam.y += my - pinch.my;
      zoomAt(mx, my, d / pinch.d);
      pinch = { d, mx, my };
      return;
    }
    if (!drag || drag.id !== e.pointerId) return;
    if (!drag.moved) {
      if (Math.hypot(p.x - drag.x, p.y - drag.y) < (drag.touch ? 8 : 4)) return;
      drag.moved = true;
      canvas.classList.add('grabbing');
    }
    cam.x += p.x - prev.x; cam.y += p.y - prev.y;
    drag.trail.push({ t: e.timeStamp, x: p.x, y: p.y });
    if (drag.trail.length > 6) drag.trail.shift();
    schedule();
  });

  function pointerEnd(e) {
    if (!pts.has(e.pointerId)) return;
    const p = at(e);
    pts.delete(e.pointerId);
    if (pts.size < 2) pinch = null;
    if (pts.size === 1 && drag) {
      // One finger stays after a pinch: it pans from where it is.
      drag.id = pts.keys().next().value; drag.trail = [];
    }
    if (pts.size) return;
    canvas.classList.remove('grabbing');
    const d = drag;
    drag = null;
    if (!d) return;
    if (e.type === 'pointercancel') return;
    if (!d.moved) { if (d.button === 0) tap(p, d); return; }
    // A finger that leaves with speed lets the canvas glide on.
    const tr = d.trail;
    if (d.touch && tr.length >= 2) {
      const a = tr[0], b = tr[tr.length - 1], dt = b.t - a.t;
      if (dt > 0 && e.timeStamp - b.t < 60) {
        const vx = (b.x - a.x) / dt, vy = (b.y - a.y) / dt;
        if (Math.hypot(vx, vy) > 0.25) startGlide(vx, vy);
      }
    }
  }
  canvas.addEventListener('pointerup', pointerEnd);
  canvas.addEventListener('pointercancel', pointerEnd);
  canvas.addEventListener('contextmenu', (e) => e.preventDefault());
  canvas.addEventListener('auxclick', (e) => e.preventDefault());

  function startGlide(vx, vy) {
    const g = glide = { vx, vy, t: performance.now() };
    const step = (now) => {
      if (glide !== g) return;
      const dt = Math.min(40, now - g.t);
      g.t = now;
      cam.x += g.vx * dt; cam.y += g.vy * dt;
      const k = Math.pow(0.995, dt);
      g.vx *= k; g.vy *= k;
      schedule();
      if (Math.hypot(g.vx, g.vy) > 0.02) requestAnimationFrame(step); else glide = null;
    };
    requestAnimationFrame(step);
  }

  function tap(p, d) {
    if (d.pin && d.pin.dataset.id) return openId === d.pin.dataset.id ? closeThread() : openThread(d.pin.dataset.id);
    if (space) return;
    if (tool === 'comment') return startDraft(p.x, p.y);
    if (openId || draft) closeThread();
    const f = frameAt(p.x, p.y), id = f ? f.meta.id : null, now = performance.now();
    if (id && lastTap && lastTap.id === id && now - lastTap.t < 320) { fitFrame(id, 240, 4); lastTap = null; }
    else lastTap = { id, t: now };
    select(id);
  }

  new ResizeObserver(() => {
    rect = canvas.getBoundingClientRect();
    vw = rect.width; vh = rect.height;
    if (needFit && vw && frames.size) { needFit = false; Object.assign(cam, rectCam(bounds(), 1)); }
    lastZ = 0;
    applyCam();
  }).observe(canvas);

  // ---------- data ----------

  let loadSeq = 0;
  async function load(focus) {
    const seq = ++loadSeq;
    let next = null;
    try {
      const r = await fetch('data/index.json?t=' + Date.now(), { cache: 'no-store' });
      if (r.ok) next = await r.json();
    } catch { /* the worker has not written yet */ }
    if (seq !== loadSeq || !next || !Array.isArray(next.docs)) return;
    if (next.rev && index.rev && next.rev < index.rev) return;
    index = next;
    const now = Date.now();
    pendingOps = pendingOps.filter((op) => op.until > now);
    for (const op of pendingOps) { const d = index.docs.find((x) => x.id === op.doc); if (d) applyOp(d, op); }
    sync(focus);
  }

  function sync(focus) {
    const first = docId === null;
    const want = focus || (first ? store.get('at') || index.focus : null);
    if (want && index.docs.some((d) => d.id === want.doc)) {
      docId = want.doc;
      const d = doc();
      pageId = d.pages.some((p) => p.id === want.page) ? want.page : (d.pages.some((p) => p.id === pageId) ? pageId : null);
    }
    if (!doc()) docId = index.docs[0] ? index.docs[0].id : null;
    const d = doc();
    if (d && !page()) pageId = d.pages[0] ? d.pages[0].id : null;
    renderSide(); renderPage(); renderThreads(); refreshPop();
    if (focus && focus.frame && frames.has(focus.frame)) { select(focus.frame); fitFrame(focus.frame, 260); }
    else if (focus && focus.doc === docId) fitAll(260);
  }

  const theme = params.get('theme') || (S && S.theme);
  if (theme === 'dark' || theme === 'light') document.documentElement.dataset.theme = theme;
  if (narrow() || store.get('side') === false) app.classList.add('side-off');

  if (S) {
    // Events come from all machines of the account. This page shows the worker of its own machine only.
    const mine = (ev) => !ev.machine || !S.machine || ev.machine === S.machine;
    S.sub('nigma.changed', (ev) => { if (mine(ev)) load(ev.data && ev.data.focus); });
    S.sub('nigma.exported', (ev) => { if (mine(ev)) onExported(ev.data); });
    S.sub('nigma.told', (ev) => { if (mine(ev) && ev.data && ev.data.doc === docId) toast(ev.data.ok ? 'Sent to agent' : 'No agent session'); });
    S.sub('nigma.failed', (ev) => {
      const d = ev.data || {};
      if (!mine(ev) || d.doc !== docId) return;
      // The worker did not do it: take the change back and say why.
      pendingOps = pendingOps.filter((op) => op.doc !== d.doc);
      toast('Not saved: ' + (d.error || 'error'), { ms: 7000 });
      load();
    });
    S.pub('nigma.hello', {}).catch(() => {});
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) load(); });
  load();
  canvas.focus({ preventScroll: true });

  // A test hook. Only the development shim (dev-tools/) sets `dev`.
  if (S && S.dev) window.nigma = { cam, flyTo, fitAll, frames };
})();
