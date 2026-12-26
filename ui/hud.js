import { h, icon, store } from "./store.js";

class NigmaHud extends HTMLElement {
  connectedCallback() {
    this.toastsEl = h("div", { id: "toasts" });
    this.render();
    store.addEventListener("change", () => this.render());
    store.addEventListener("zoom-changed", () => {
      const zt = this.querySelector(".zoom-val");
      if (zt) zt.textContent = Math.round(store.zoom * 100) + "%";
    });
    store.addEventListener("toast", (e) => this.showToast(e.detail));
    document.addEventListener("click", () => {
      const m = document.getElementById("menu");
      if (m) m.hidden = true;
    });
  }

  showToast({ text, url, name, ms = 3600 }) {
    const t = h("div", { class: "toast" }, h("span", {}, text));
    if (url) {
      t.append(
        h(
          "button",
          {
            onClick: () =>
              void store.downloadBlob(url, name).catch((err) => this.showToast({ text: err.message })),
          },
          "Download"
        )
      );
    }
    this.toastsEl.append(t);
    setTimeout(() => t.remove(), url ? 10000 : ms);
  }

  async runExport(format, scope) {
    if (!store.fileId || !store.pageId) return;
    const frameId = scope === "frame" ? store.selFrameId || store.page?.frames?.[0]?.id : null;
    store.toast(`Exporting ${format.toUpperCase()}...`, { ms: 2000 });
    try {
      const res = await store.sendReq(
        "export",
        {
          fileId: store.fileId,
          page: store.pageId,
          frame: frameId,
          format,
        },
        45000
      );
      store.toast(`Exported ${res.name}`, { url: res.url, name: res.name });
    } catch (err) {
      store.toast(err.message);
    }
  }

  openExportMenu(anchor) {
    const menu = document.getElementById("menu");
    if (!menu) return;
    menu.innerHTML = "";
    const browserOk = store.meta.browser?.available;
    const selName = store.selFrameId || store.page?.frames?.[0]?.title || "Frame";

    menu.append(h("div", { class: "label" }, `Frame (${selName})`));
    for (const fmt of ["png", "pdf", "svg", "html"]) {
      const needsBrowser = fmt === "png" || fmt === "pdf";
      menu.append(
        h(
          "button",
          {
            disabled: needsBrowser && !browserOk,
            onClick: () => {
              menu.hidden = true;
              void this.runExport(fmt, "frame");
            },
          },
          h("span", {}, `Export ${fmt.toUpperCase()}`),
          needsBrowser && !browserOk && h("small", {}, "No browser")
        )
      );
    }
    menu.append(h("hr", {}));
    menu.append(h("div", { class: "label" }, "Page"));
    menu.append(
      h(
        "button",
        {
          disabled: !browserOk,
          onClick: () => {
            menu.hidden = true;
            void this.runExport("pdf", "page");
          },
        },
        h("span", {}, "Export full page PDF"),
        !browserOk && h("small", {}, "No browser")
      )
    );
    if (!browserOk) {
      menu.append(
        h("hr", {}),
        h("div", { class: "side-note warn" }, "Browser offline. Set NIGMA_BROWSER_WS or NIGMA_CDP_URL.")
      );
    }

    const r = anchor.getBoundingClientRect();
    menu.style.left = Math.max(8, r.right - 220) + "px";
    menu.style.top = r.bottom + 4 + "px";
    menu.hidden = false;
  }

  openZoomMenu(anchor) {
    const menu = document.getElementById("menu");
    if (!menu) return;
    menu.innerHTML = "";
    const items = [
      ["Zoom in", "+", () => store.emit("zoom-step", { dir: 1 })],
      ["Zoom out", "-", () => store.emit("zoom-step", { dir: -1 })],
      ["Zoom to 100%", "⌘0", () => store.emit("zoom-to", { z: 1 })],
      ["Zoom to fit", "⇧1", () => store.emit("fit-all")],
    ];
    for (const [label, key, fn] of items) {
      menu.append(
        h(
          "button",
          {
            onClick: () => {
              menu.hidden = true;
              fn();
            },
          },
          h("span", {}, label),
          h("kbd", {}, key)
        )
      );
    }
    const r = anchor.getBoundingClientRect();
    menu.style.left = Math.max(8, r.right - 210) + "px";
    menu.style.top = r.bottom + 4 + "px";
    menu.hidden = false;
  }

  render() {
    const pageName = store.page?.name || store.project?.name || "Nigma";
    const openCount = store.openCommentsCount;

    const exportBtn = h(
      "button",
      {
        class: "pill",
        title: "Export",
        onClick: (e) => {
          e.stopPropagation();
          this.openExportMenu(exportBtn);
        },
      },
      icon("M8 2.5v7.5M5 7l3 3 3-3M3 12.5h10"),
      h("span", { class: "wide" }, "Export")
    );

    const zoomBtn = h(
      "button",
      {
        class: "pill zoom",
        title: "Zoom",
        onClick: (e) => {
          e.stopPropagation();
          this.openZoomMenu(zoomBtn);
        },
      },
      h("span", { class: "zoom-val" }, Math.round(store.zoom * 100) + "%"),
      icon("M4.5 6.5 8 10l3.5-3.5")
    );

    const hudLeft = h(
      "div",
      { class: "hud hud-left" },
      h(
        "button",
        {
          class: "pill",
          title: "Open sidebar",
          onClick: () => store.setSideOpen(true),
        },
        icon("M6.5 3v10M2.5 3h11v10h-11Z"),
        h("span", {}, pageName)
      )
    );

    const hudRight = h(
      "div",
      { class: "hud hud-right" },
      h(
        "button",
        {
          class: `pill ${store.commentsOpen ? "on" : ""}`,
          title: "Comments",
          onClick: () => store.setCommentsOpen(!store.commentsOpen),
        },
        icon("M13.5 7.6c0 2.8-2.5 5-5.5 5-.8 0-1.6-.2-2.3-.4L2.8 13l.7-2.4c-.6-.9-1-1.9-1-3 0-2.8 2.5-5 5.5-5s5.5 2.2 5.5 5Z"),
        h("span", {}, openCount > 0 ? String(openCount) : "")
      ),
      exportBtn,
      zoomBtn
    );

    const toolbar = h(
      "div",
      { class: "hud toolbar", role: "toolbar" },
      h(
        "button",
        {
          class: `tool ${store.tool === "move" ? "on" : ""}`,
          title: "Move (V)",
          onClick: () => store.setTool("move"),
        },
        icon("M3.5 2.5 12.5 7 8.6 8.5 7 12.5Z")
      ),
      h(
        "button",
        {
          class: `tool ${store.tool === "comment" ? "on" : ""}`,
          title: "Comment (C)",
          onClick: () => store.setTool("comment"),
        },
        icon("M13.5 7.6c0 2.8-2.5 5-5.5 5-.8 0-1.6-.2-2.3-.4L2.8 13l.7-2.4c-.6-.9-1-1.9-1-3 0-2.8 2.5-5 5.5-5s5.5 2.2 5.5 5Z")
      ),
      h("span", { class: "sep" }),
      h(
        "button",
        {
          class: "tool",
          title: "Zoom to fit (Shift+1)",
          onClick: () => store.emit("fit-all"),
        },
        icon("M2.5 6V3.5a1 1 0 0 1 1-1H6M10 2.5h2.5a1 1 0 0 1 1 1V6M13.5 10v2.5a1 1 0 0 1-1 1H10M6 13.5H3.5a1 1 0 0 1-1-1V10")
      )
    );

    // Keep toastsEl intact across renders
    this.innerHTML = "";
    this.append(hudLeft, hudRight, toolbar, this.toastsEl);
  }
}

customElements.define("nigma-hud", NigmaHud);
