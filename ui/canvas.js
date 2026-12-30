import { ago, h, icon, ICONS, rid, store } from "./store.js";

const Z_MIN = 0.02;
const Z_MAX = 32;
const STEPS = [0.05, 0.1, 0.25, 0.5, 0.75, 1, 1.5, 2, 4, 8];

class NigmaCanvas extends HTMLElement {
  cam = { x: 40, y: 60, z: 1 };
  vw = 0;
  vh = 0;
  raf = 0;
  moving = false;
  settleT = 0;
  fly = 0;
  frames = new Map(); // frameId -> { meta, box, tag, shownHash, mode }
  htmlCache = new Map(); // hash -> Promise<string>
  renderedPageKey = "";

  connectedCallback() {
    this.root = h("div", { class: "canvas-root", tabindex: "0", "aria-label": "Canvas" });
    this.world = h("div", { class: "world" });
    this.over = h("div", { class: "over" });
    this.overIn = h("div", { class: "over-in" });
    this.selSize = h("span", {});
    this.selbox = h("div", { class: "selbox" }, this.selSize);
    this.pinsLayer = h("div", {});
    this.popLayer = h("div", {});
    this.overIn.append(this.selbox, this.pinsLayer);
    this.over.append(this.overIn, this.popLayer);
    this.emptyEl = h(
      "div",
      { class: "empty", hidden: true },
      h("div", { class: "empty-title" }, "No frames yet"),
      h("div", {}, "Run ", h("code", {}, "sadeem nigma init <project>"), " or ask your agent to draw in ", h("code", {}, "~/nigma/"), ".")
    );
    this.root.append(this.world, this.over, this.emptyEl);
    this.append(this.root);

    this.ro = new ResizeObserver(() => {
      const r = this.root.getBoundingClientRect();
      this.vw = r.width;
      this.vh = r.height;
      this.schedule();
    });
    this.ro.observe(this.root);

    this.bindInput();
    store.addEventListener("change", () => this.sync());
    store.addEventListener("fit-all", () => this.fitAll(200));
    store.addEventListener("focus-frame", (e) => this.fitFrame(e.detail.frameId, 220));
    store.addEventListener("zoom-step", (e) => this.zoomStep(e.detail.dir));
    store.addEventListener("zoom-to", (e) => this.zoomTo(e.detail.z));
    store.addEventListener("focus-thread", (e) => this.focusThread(e.detail.threadId));
  }

  clampZ(z) {
    return Math.min(Z_MAX, Math.max(Z_MIN, z));
  }

  schedule() {
    if (!this.raf) this.raf = requestAnimationFrame(() => this.applyCam());
  }

  applyCam() {
    this.raf = 0;
    const { x, y, z } = this.cam;
    if (!this.moving) {
      this.moving = true;
      this.world.classList.add("moving");
    }
    this.world.style.transform = `translate(${x}px,${y}px) scale(${z})`;
    this.overIn.style.transform = `translate(${x}px,${y}px)`;
    this.layoutOver();
    if (Math.abs(store.zoom - z) > 0.005) {
      store.zoom = z;
      store.emit("zoom-changed", { z });
    }
    clearTimeout(this.settleT);
    this.settleT = setTimeout(() => this.settle(), 140);
  }

  settle() {
    const dpr = window.devicePixelRatio || 1;
    this.cam.x = Math.round(this.cam.x * dpr) / dpr;
    this.cam.y = Math.round(this.cam.y * dpr) / dpr;
    this.world.style.transform = `translate(${this.cam.x}px,${this.cam.y}px) scale(${this.cam.z})`;
    this.overIn.style.transform = `translate(${this.cam.x}px,${this.cam.y}px)`;
    this.moving = false;
    this.world.classList.remove("moving");
    this.mountVisible();
  }

  flyTo(target, ms = 200) {
    if (this.fly) cancelAnimationFrame(this.fly);
    if (!ms || !this.vw) {
      Object.assign(this.cam, target);
      this.schedule();
      return;
    }
    const s = { ...this.cam };
    const t0 = performance.now();
    const step = (now) => {
      const u = Math.min(1, (now - t0) / ms);
      const e = 1 - Math.pow(1 - u, 3);
      this.cam.z = s.z * Math.pow(target.z / s.z, e);
      this.cam.x = s.x + (target.x - s.x) * e;
      this.cam.y = s.y + (target.y - s.y) * e;
      if (u >= 1) {
        Object.assign(this.cam, target);
        this.fly = 0;
      } else {
        this.fly = requestAnimationFrame(step);
      }
      this.schedule();
    };
    this.fly = requestAnimationFrame(step);
  }

  rectCam(r, maxZ = 1) {
    const padX = window.innerWidth <= 720 ? 18 : 48;
    const padT = 76;
    const padB = 96;
    const aw = Math.max(40, this.vw - padX * 2);
    const ah = Math.max(40, this.vh - padT - padB);
    const z = this.clampZ(Math.min(aw / r.w, ah / r.h, maxZ));
    return {
      z,
      x: padX + (aw - r.w * z) / 2 - r.x * z,
      y: padT + (ah - r.h * z) / 2 - r.y * z,
    };
  }

  fitAll(ms = 200) {
    if (this.frames.size === 0) return;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const f of this.frames.values()) {
      x0 = Math.min(x0, f.meta.x);
      y0 = Math.min(y0, f.meta.y);
      x1 = Math.max(x1, f.meta.x + f.meta.w);
      y1 = Math.max(y1, f.meta.y + f.meta.h);
    }
    this.flyTo(this.rectCam({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 }, 1), ms);
  }

  fitFrame(frameId, ms = 220) {
    const f = this.frames.get(frameId);
    if (f) this.flyTo(this.rectCam(f.meta, 1), ms);
  }

  zoomStep(dir) {
    const z = this.cam.z;
    const next =
      dir > 0
        ? STEPS.find((s) => s > z * 1.02) || Z_MAX
        : [...STEPS].reverse().find((s) => s < z * 0.98) || Z_MIN;
    this.zoomTo(next);
  }

  zoomTo(z) {
    const k = z / this.cam.z;
    this.flyTo(
      {
        z,
        x: this.vw / 2 - (this.vw / 2 - this.cam.x) * k,
        y: this.vh / 2 - (this.vh / 2 - this.cam.y) * k,
      },
      160
    );
  }

  focusThread(threadId) {
    const t = (store.fileData?.comments || []).find((c) => c.id === threadId);
    if (!t) return;
    if (t.page !== store.pageId) store.selectPage(t.page);
    const f = t.frame ? this.frames.get(t.frame) : null;
    const wx = (f ? f.meta.x : 0) + t.x;
    const wy = (f ? f.meta.y : 0) + t.y;
    const z = Math.max(this.cam.z, 0.75);
    this.flyTo({ z, x: this.vw / 2 - wx * z, y: this.vh / 2 - wy * z }, 200);
    store.openThreadId = t.id;
    this.renderPinsAndPop();
  }

  // ---------- Frame Sync & Virtualized Mounting ----------

  sync() {
    this.root.classList.toggle("commenting", store.tool === "comment");
    const page = store.page;
    const pageKey = `${store.fileId || ""}::${page?.id || ""}`;
    const list = page?.frames || [];
    this.emptyEl.hidden = list.length > 0;

    if (pageKey !== this.renderedPageKey) {
      this.world.innerHTML = "";
      for (const f of this.frames.values()) f.tag.remove();
      this.frames.clear();
      this.renderedPageKey = pageKey;
    }

    const nextIds = new Set(list.map((m) => m.id));
    for (const [id, f] of this.frames.entries()) {
      if (!nextIds.has(id)) {
        f.box.remove();
        f.tag.remove();
        this.frames.delete(id);
      }
    }

    for (const meta of list) {
      let entry = this.frames.get(meta.id);
      if (!entry) {
        const box = h("div", { class: "frame" });
        const tag = h("div", { class: "tag" }, meta.title);
        this.world.append(box);
        this.overIn.append(tag);
        entry = { meta, box, tag, shownHash: null, mode: null };
        this.frames.set(meta.id, entry);
      }
      entry.meta = meta;
      entry.box.classList.toggle("has-error", Boolean(meta.error));
      entry.box.style.left = meta.x + "px";
      entry.box.style.top = meta.y + "px";
      entry.box.style.width = meta.w + "px";
      entry.box.style.height = meta.h + "px";
      entry.tag.textContent = meta.error ? `${meta.title} (error)` : meta.title;
      entry.tag.classList.toggle("err", Boolean(meta.error));
      entry.tag.classList.toggle("sel", meta.id === store.selFrameId);
    }

    this.layoutOver();
    this.mountVisible();
    this.renderPinsAndPop();
  }

  getFrameHtml(meta) {
    let p = this.htmlCache.get(meta.hash);
    if (!p) {
      p = fetch(meta.src).then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.text();
      });
      p.catch(() => this.htmlCache.delete(meta.hash));
      this.htmlCache.set(meta.hash, p);
      if (this.htmlCache.size > 200) {
        this.htmlCache.delete(this.htmlCache.keys().next().value);
      }
    }
    return p;
  }

  mountVisible() {
    if (!this.vw) return;
    const z = this.cam.z;
    const padX = this.vw * 0.75;
    const padY = this.vh * 0.75;

    for (const entry of this.frames.values()) {
      const m = entry.meta;
      const sx = m.x * z + this.cam.x;
      const sy = m.y * z + this.cam.y;
      const visible =
        sx < this.vw + padX &&
        sx + m.w * z > -padX &&
        sy < this.vh + padY &&
        sy + m.h * z > -padY;

      if (!visible) {
        // Unmount far frames to protect mobile memory
        if (entry.shownHash !== null) {
          entry.box.innerHTML = "";
          entry.shownHash = null;
          entry.mode = null;
        }
        continue;
      }

      const wantThumb = Boolean(m.thumb) && z < 0.28;
      const wantMode = wantThumb ? "thumb" : "iframe";
      if (entry.shownHash === m.hash && entry.mode === wantMode) continue;

      if (wantThumb) {
        entry.box.innerHTML = "";
        entry.box.append(h("img", { class: "thumb", src: m.thumb, alt: "" }));
        entry.shownHash = m.hash;
        entry.mode = "thumb";
      } else {
        const targetHash = m.hash;
        entry.shownHash = targetHash;
        entry.mode = "iframe";
        void this.getFrameHtml(m).then((html) => {
          if (entry.meta.hash !== targetHash || entry.mode !== "iframe") return;
          const ifr = document.createElement("iframe");
          ifr.setAttribute("sandbox", "");
          ifr.setAttribute("scrolling", "no");
          ifr.setAttribute("aria-hidden", "true");
          ifr.tabIndex = -1;
          ifr.addEventListener(
            "load",
            () => {
              requestAnimationFrame(() => {
                while (ifr.nextSibling) ifr.nextSibling.remove();
              });
            },
            { once: true }
          );
          ifr.srcdoc = html;
          entry.box.prepend(ifr);
        });
      }
    }
  }

  layoutOver() {
    const z = this.cam.z;
    for (const entry of this.frames.values()) {
      const m = entry.meta;
      entry.tag.style.left = m.x * z + "px";
      entry.tag.style.top = m.y * z - 22 + "px";
      entry.tag.style.maxWidth = Math.max(40, m.w * z) + "px";
      entry.tag.classList.toggle("tiny", m.w * z < 36);
    }

    const sel = store.selFrameId ? this.frames.get(store.selFrameId) : null;
    if (sel) {
      this.selbox.style.display = "block";
      this.selbox.style.left = sel.meta.x * z + "px";
      this.selbox.style.top = sel.meta.y * z + "px";
      this.selbox.style.width = sel.meta.w * z + "px";
      this.selbox.style.height = sel.meta.h * z + "px";
      this.selSize.textContent = `${sel.meta.w} × ${sel.meta.h}`;
    } else {
      this.selbox.style.display = "none";
    }

    // Position comment pins
    for (const pin of this.pinsLayer.children) {
      const wx = Number(pin.dataset.wx);
      const wy = Number(pin.dataset.wy);
      pin.style.left = wx * z + "px";
      pin.style.top = wy * z + "px";
    }
  }

  // ---------- Pins & Inline Comment Popover ----------

  renderPinsAndPop() {
    this.pinsLayer.innerHTML = "";
    this.popLayer.innerHTML = "";
    const page = store.page;
    if (!page) return;

    const threads = (store.fileData?.comments || []).filter(
      (c) => c.page === page.id && (store.showResolved || !c.resolved)
    );

    threads.forEach((t, idx) => {
      const f = t.frame ? this.frames.get(t.frame) : null;
      const wx = (f ? f.meta.x : 0) + t.x;
      const wy = (f ? f.meta.y : 0) + t.y;
      const pin = h(
        "button",
        {
          class: `pin ${t.resolved ? "resolved" : ""} ${store.openThreadId === t.id ? "open" : ""}`,
          dataset: { wx: String(wx), wy: String(wy) },
          title: t.messages[0]?.text || "Comment",
          onClick: (e) => {
            e.stopPropagation();
            store.openThreadId = store.openThreadId === t.id ? null : t.id;
            store.draftPin = null;
            this.renderPinsAndPop();
          },
        },
        h("i", {}, String(idx + 1))
      );
      this.pinsLayer.append(pin);

      if (store.openThreadId === t.id) {
        this.renderPopover(t, wx, wy);
      }
    });

    if (store.draftPin && store.draftPin.page === page.id) {
      const dp = store.draftPin;
      const f = dp.frame ? this.frames.get(dp.frame) : null;
      const wx = (f ? f.meta.x : 0) + dp.x;
      const wy = (f ? f.meta.y : 0) + dp.y;
      this.pinsLayer.append(
        h(
          "div",
          {
            class: "pin draft",
            dataset: { wx: String(wx), wy: String(wy) },
          },
          h("i", {}, "+")
        )
      );
      this.renderDraftPopover(dp, wx, wy);
    }

    this.layoutOver();
  }

  placePop(pop, wx, wy) {
    const sx = wx * this.cam.z + this.cam.x + 14;
    const sy = wy * this.cam.z + this.cam.y - 24;
    pop.style.left = Math.max(8, Math.min(this.vw - 300, sx)) + "px";
    pop.style.top = Math.max(54, Math.min(this.vh - 220, sy)) + "px";
  }

  renderPopover(thread, wx, wy) {
    const msgs = h("div", { class: "msgs" });
    for (const m of thread.messages) {
      msgs.append(
        h(
          "div",
          { class: `msg ${m.from !== "user" ? "agent" : ""}` },
          h("b", {}, m.from === "user" ? "You" : m.from),
          h("time", {}, ago(m.at)),
          h("p", {}, m.text)
        )
      );
    }

    const ta = h("textarea", { placeholder: "Reply..." });
    const sendBtn = h(
      "button",
      {
        class: "send",
        title: "Send reply",
        onClick: async () => {
          const text = ta.value.trim();
          if (!text) return;
          sendBtn.disabled = true;
          try {
            await store.sendReq("comment", {
              fileId: store.fileId,
              action: "reply",
              threadId: thread.id,
              text,
            });
            ta.value = "";
          } catch (err) {
            store.toast(err.message);
          } finally {
            sendBtn.disabled = false;
          }
        },
      },
      icon(ICONS.send)
    );
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        sendBtn.click();
      }
    });

    const pop = h(
      "div",
      { class: "pop", onClick: (e) => e.stopPropagation() },
      h(
        "div",
        { class: "pop-head" },
        h("span", {}, thread.frame || "Canvas"),
        h(
          "button",
          {
            class: "icon-btn",
            title: thread.resolved ? "Reopen" : "Resolve",
            onClick: () =>
              void store
                .sendReq("comment", {
                  fileId: store.fileId,
                  action: thread.resolved ? "reopen" : "resolve",
                  threadId: thread.id,
                })
                .catch((err) => store.toast(err.message)),
          },
          icon(thread.resolved ? ICONS.undo : ICONS.check)
        ),
        h(
          "button",
          {
            class: "icon-btn",
            title: "Delete",
            onClick: () => {
              store.openThreadId = null;
              void store
                .sendReq("comment", {
                  fileId: store.fileId,
                  action: "delete",
                  threadId: thread.id,
                })
                .catch((err) => store.toast(err.message));
            },
          },
          icon(ICONS.trash)
        ),
        h(
          "button",
          {
            class: "icon-btn",
            title: "Close",
            onClick: () => {
              store.openThreadId = null;
              this.renderPinsAndPop();
            },
          },
          icon(ICONS.close)
        )
      ),
      msgs,
      h("div", { class: "compose" }, ta, sendBtn)
    );
    this.placePop(pop, wx, wy);
    this.popLayer.append(pop);
  }

  renderDraftPopover(dp, wx, wy) {
    const ta = h("textarea", { placeholder: "Add a comment..." });
    const sendBtn = h(
      "button",
      {
        class: "send",
        title: "Post comment",
        onClick: async () => {
          const text = ta.value.trim();
          if (!text) return;
          sendBtn.disabled = true;
          const id = rid();
          try {
            await store.sendReq("comment", {
              fileId: store.fileId,
              action: "add",
              threadId: id,
              page: dp.page,
              frame: dp.frame,
              x: Math.round(dp.x),
              y: Math.round(dp.y),
              text,
            });
            store.draftPin = null;
            store.openThreadId = id;
            store.setTool("move");
          } catch (err) {
            store.toast(err.message);
          } finally {
            sendBtn.disabled = false;
          }
        },
      },
      icon(ICONS.send)
    );
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        sendBtn.click();
      } else if (e.key === "Escape") {
        store.draftPin = null;
        this.renderPinsAndPop();
      }
    });

    const pop = h(
      "div",
      { class: "pop", onClick: (e) => e.stopPropagation() },
      h(
        "div",
        { class: "pop-head" },
        h("span", {}, dp.frame ? `Comment on ${dp.frame}` : "Canvas comment"),
        h(
          "button",
          {
            class: "icon-btn",
            onClick: () => {
              store.draftPin = null;
              this.renderPinsAndPop();
            },
          },
          icon(ICONS.close)
        )
      ),
      h("div", { class: "compose" }, ta, sendBtn)
    );
    this.placePop(pop, wx, wy);
    this.popLayer.append(pop);
    setTimeout(() => ta.focus(), 10);
  }

  // ---------- Pointer, Wheel, Touch & Keyboard ----------

  hitFrame(wx, wy) {
    for (const entry of this.frames.values()) {
      const m = entry.meta;
      if (wx >= m.x && wx <= m.x + m.w && wy >= m.y && wy <= m.y + m.h) {
        return entry.meta;
      }
    }
    return null;
  }

  bindInput() {
    let dragging = false;
    let moved = false;
    let lastX = 0;
    let lastY = 0;
    const pointers = new Map();
    let pinchDist = 0;

    this.root.addEventListener(
      "wheel",
      (e) => {
        e.preventDefault();
        const r = this.root.getBoundingClientRect();
        const sx = e.clientX - r.left;
        const sy = e.clientY - r.top;
        if (e.ctrlKey || e.metaKey) {
          const factor = Math.exp(-e.deltaY * 0.008);
          const z = this.clampZ(this.cam.z * factor);
          const k = z / this.cam.z;
          this.cam.x = sx - (sx - this.cam.x) * k;
          this.cam.y = sy - (sy - this.cam.y) * k;
          this.cam.z = z;
        } else {
          this.cam.x -= e.deltaX;
          this.cam.y -= e.deltaY;
        }
        this.schedule();
      },
      { passive: false }
    );

    this.root.addEventListener("pointerdown", (e) => {
      if (e.target.closest(".pop, .pin")) return;
      document.getElementById("menu").hidden = true;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      this.root.setPointerCapture(e.pointerId);
      if (pointers.size === 1) {
        dragging = true;
        moved = false;
        lastX = e.clientX;
        lastY = e.clientY;
        if (store.tool !== "comment") this.root.classList.add("grabbing");
      } else if (pointers.size === 2) {
        const [a, b] = Array.from(pointers.values());
        pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
      }
    });

    this.root.addEventListener("pointermove", (e) => {
      if (!pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size === 2) {
        const [a, b] = Array.from(pointers.values());
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        if (pinchDist > 0) {
          const r = this.root.getBoundingClientRect();
          const mx = (a.x + b.x) / 2 - r.left;
          const my = (a.y + b.y) / 2 - r.top;
          const z = this.clampZ(this.cam.z * (d / pinchDist));
          const k = z / this.cam.z;
          this.cam.x = mx - (mx - this.cam.x) * k;
          this.cam.y = my - (my - this.cam.y) * k;
          this.cam.z = z;
          this.schedule();
        }
        pinchDist = d;
        moved = true;
        return;
      }
      if (!dragging) return;
      const dx = e.clientX - lastX;
      const dy = e.clientY - lastY;
      if (Math.hypot(dx, dy) > 2) moved = true;
      if (moved && store.tool !== "comment") {
        this.cam.x += dx;
        this.cam.y += dy;
        this.schedule();
      }
      lastX = e.clientX;
      lastY = e.clientY;
    });

    const endPtr = (e) => {
      pointers.delete(e.pointerId);
      if (pointers.size < 2) pinchDist = 0;
      if (!dragging) return;
      dragging = false;
      this.root.classList.remove("grabbing");
      if (!moved && store.page) {
        const r = this.root.getBoundingClientRect();
        const wx = (e.clientX - r.left - this.cam.x) / this.cam.z;
        const wy = (e.clientY - r.top - this.cam.y) / this.cam.z;
        const hit = this.hitFrame(wx, wy);
        if (store.tool === "comment") {
          store.openThreadId = null;
          store.draftPin = {
            page: store.page.id,
            frame: hit ? hit.id : null,
            x: hit ? wx - hit.x : wx,
            y: hit ? wy - hit.y : wy,
          };
          this.renderPinsAndPop();
        } else {
          store.selFrameId = hit ? hit.id : null;
          store.openThreadId = null;
          store.draftPin = null;
          store.emit("change");
        }
      }
    };
    this.root.addEventListener("pointerup", endPtr);
    this.root.addEventListener("pointercancel", endPtr);

    this.root.addEventListener("dblclick", (e) => {
      const r = this.root.getBoundingClientRect();
      const wx = (e.clientX - r.left - this.cam.x) / this.cam.z;
      const wy = (e.clientY - r.top - this.cam.y) / this.cam.z;
      const hit = this.hitFrame(wx, wy);
      if (hit) {
        store.selFrameId = hit.id;
        this.fitFrame(hit.id, 220);
        store.emit("change");
      }
    });

    window.addEventListener("keydown", (e) => {
      if (e.target.closest("input, textarea, select")) return;
      if (e.key === "v" || e.key === "V" || e.key === "Escape") {
        store.setTool("move");
        store.openThreadId = null;
        this.renderPinsAndPop();
      } else if (e.key === "c" || e.key === "C") {
        store.setTool("comment");
      } else if (e.key === "+" || e.key === "=") {
        this.zoomStep(1);
      } else if (e.key === "-") {
        this.zoomStep(-1);
      } else if ((e.metaKey || e.ctrlKey) && e.key === "0") {
        e.preventDefault();
        this.zoomTo(1);
      } else if (e.shiftKey && e.key === "!") {
        this.fitAll(200);
      } else if (e.key === "n" || e.key === "N") {
        this.stepFrame(e.shiftKey ? -1 : 1);
      }
    });
  }

  stepFrame(dir) {
    const list = store.page?.frames || [];
    if (list.length === 0) return;
    const idx = list.findIndex((f) => f.id === store.selFrameId);
    const next = list[(idx + dir + list.length) % list.length];
    store.selFrameId = next.id;
    store.emit("change");
    this.fitFrame(next.id, 200);
  }
}

customElements.define("nigma-canvas", NigmaCanvas);
