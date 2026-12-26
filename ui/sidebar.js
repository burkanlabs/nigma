import { h, icon, ICONS, store } from "./store.js";

class NigmaSidebar extends HTMLElement {
  connectedCallback() {
    this.render();
    store.addEventListener("change", () => this.render());
  }

  openProjectMenu(anchor) {
    const menu = document.getElementById("menu");
    if (!menu) return;
    menu.innerHTML = "";
    menu.append(h("div", { class: "label" }, "Projects"));
    for (const p of store.meta.projects) {
      const btn = h(
        "button",
        {
          class: p.id === store.projectId ? "on" : "",
          onClick: () => {
            menu.hidden = true;
            void store.selectProject(p.id);
          },
        },
        h("span", {}, p.name),
        h("small", {}, `${p.files.length} file${p.files.length === 1 ? "" : "s"}`)
      );
      menu.append(btn);
    }
    const r = anchor.getBoundingClientRect();
    menu.style.left = Math.min(r.left, window.innerWidth - 220) + "px";
    menu.style.top = r.bottom + 4 + "px";
    menu.hidden = false;
  }

  render() {
    const proj = store.project;
    const file = store.fileData;
    const page = store.page;

    this.innerHTML = "";

    const projBtn = h(
      "button",
      {
        class: "doc-btn",
        title: "Switch project",
        onClick: (e) => {
          e.stopPropagation();
          this.openProjectMenu(projBtn);
        },
      },
      h("span", {}, proj?.name || "Nigma"),
      icon("M4.5 6.5 8 10l3.5-3.5")
    );

    const closeBtn = h(
      "button",
      {
        class: "icon-btn",
        title: "Hide sidebar",
        onClick: () => store.setSideOpen(false),
      },
      icon("M6.5 3v10M2.5 3h11v10h-11Z")
    );

    const scroll = h("div", { class: "side-scroll" });

    // Files section
    if (proj && proj.files.length > 0) {
      scroll.append(h("div", { class: "label" }, "Files"));
      const fileList = h("div", { class: "list" });
      for (const f of proj.files) {
        fileList.append(
          h(
            "button",
            {
              class: `row ${f.id === store.fileId ? "on" : ""}`,
              onClick: () => void store.selectFile(f.id),
            },
            icon(ICONS.file),
            h("span", {}, f.name),
            f.errorsCount > 0 && h("span", { class: "badge err" }, `${f.errorsCount}!`),
            f.openComments > 0 && h("span", { class: "badge" }, String(f.openComments))
          )
        );
      }
      scroll.append(fileList);
    }

    // Pages section
    if (file && file.pages.length > 0) {
      scroll.append(h("div", { class: "label" }, "Pages"));
      const pageList = h("div", { class: "list" });
      for (const pg of file.pages) {
        pageList.append(
          h(
            "button",
            {
              class: `row ${pg.id === store.pageId ? "on" : ""}`,
              onClick: () => {
                store.selectPage(pg.id);
                if (window.innerWidth <= 720) store.setSideOpen(false);
              },
            },
            icon(ICONS.page),
            h("span", {}, pg.name),
            h("small", {}, String(pg.frames.length))
          )
        );
      }
      scroll.append(pageList);
    }

    // Frames section
    if (page && page.frames.length > 0) {
      scroll.append(h("div", { class: "label" }, "Frames"));
      const frameList = h("div", { class: "list" });
      for (const fr of page.frames) {
        frameList.append(
          h(
            "button",
            {
              class: `row ${fr.id === store.selFrameId ? "sel" : ""}`,
              onClick: () => {
                store.selFrameId = fr.id;
                store.emit("change");
                store.emit("focus-frame", { frameId: fr.id });
                if (window.innerWidth <= 720) store.setSideOpen(false);
              },
            },
            icon(ICONS.frame),
            h("span", {}, fr.title),
            fr.error
              ? h("span", { class: "badge err" }, "err")
              : h("small", {}, `${fr.w}×${fr.h}`)
          )
        );
      }
      scroll.append(frameList);
    }

    this.append(h("div", { class: "side-head" }, projBtn, closeBtn), scroll);
  }
}

customElements.define("nigma-sidebar", NigmaSidebar);
