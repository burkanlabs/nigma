// Nigma v2 - Shared reactive store, helpers, and reliable req/res over Sadeem pub/sub.

const S = window.sadeem || null;

export function rid() {
  return Math.random().toString(36).slice(2, 10);
}

export function ago(iso) {
  const t = Date.parse(iso);
  if (!t) return "";
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return "now";
  if (s < 3600) return Math.floor(s / 60) + "m";
  if (s < 86400) return Math.floor(s / 3600) + "h";
  return Math.floor(s / 86400) + "d";
}

export function h(tag, props, ...kids) {
  const n = document.createElement(tag);
  for (const k in props || {}) {
    if (k === "class") n.className = props[k];
    else if (k === "dataset") Object.assign(n.dataset, props[k]);
    else if (k.startsWith("on") && typeof props[k] === "function") {
      n.addEventListener(k.slice(2).toLowerCase(), props[k]);
    } else if (k in n && k !== "title") n[k] = props[k];
    else if (props[k] != null) n.setAttribute(k, props[k]);
  }
  n.append(...kids.filter((x) => x != null && x !== false));
  return n;
}

export function icon(d) {
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 16 16");
  const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
  p.setAttribute("d", d);
  s.append(p);
  return s;
}

export const ICONS = {
  frame: "M5 2.5v11M11 2.5v11M2.5 5h11M2.5 11h11",
  file: "M4 2.5h5.5L12.5 5.5v8a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1v-10a1 1 0 0 1 1-1Z",
  page: "M3 4.5h10M3 8h10M3 11.5h6",
  check: "m3.5 8.5 3 3 6-7",
  trash: "M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 8.5h6l.5-8.5",
  close: "m4 4 8 8M12 4l-8 8",
  send: "M8 12.5v-9M4.5 7 8 3.5 11.5 7",
  undo: "M4 6.5h5a3 3 0 0 1 0 6H6M4 6.5l2.5-2.5M4 6.5 6.5 9",
};

class NigmaStore extends EventTarget {
  meta = {
    rev: 0,
    instance: "",
    machine: "",
    formats: ["html", "svg"],
    browser: { available: false, mode: "none" },
    sessions: [],
    projects: [],
  };
  projectId = null;
  fileId = null;
  fileData = null;
  pageId = null;
  selFrameId = null;
  tool = "move";
  openThreadId = null;
  draftPin = null;
  showResolved = false;
  commentsOpen = false;
  sideOpen = window.innerWidth > 720;
  selectedSessionId = "";
  zoom = 1;

  pendingReqs = new Map();

  emit(name, detail) {
    this.dispatchEvent(new CustomEvent(name, { detail }));
  }

  get project() {
    return this.meta.projects.find((p) => p.id === this.projectId) || null;
  }

  get page() {
    return this.fileData?.pages?.find((p) => p.id === this.pageId) || null;
  }

  get openCommentsCount() {
    return (this.fileData?.comments || []).filter((c) => !c.resolved).length;
  }

  toast(text, opts = {}) {
    this.emit("toast", { text, ...opts });
  }

  async loadMeta(focus) {
    try {
      const r = await fetch("data/meta.json?t=" + Date.now(), { cache: "no-store" });
      if (!r.ok) return;
      this.meta = await r.json();

      if (
        !this.selectedSessionId ||
        !this.meta.sessions.some((s) => s.id === this.selectedSessionId)
      ) {
        const idle = this.meta.sessions.find((s) => s.phase !== "working");
        this.selectedSessionId = idle?.id || this.meta.sessions[0]?.id || "";
      }

      if (focus?.fileId) {
        const [pid] = focus.fileId.split("/");
        if (pid) this.projectId = pid;
        this.fileId = focus.fileId;
      }

      if (!this.project && this.meta.projects.length > 0) {
        this.projectId = this.meta.projects[0].id;
      }

      const proj = this.project;
      if (proj && (!this.fileId || !proj.files.some((f) => f.id === this.fileId))) {
        this.fileId = proj.files[0]?.id || null;
      }

      await this.loadActiveFile(focus);
      this.emit("change");
    } catch (err) {
      console.error("[nigma] loadMeta failed:", err);
    }
  }

  async loadActiveFile(focus) {
    const proj = this.project;
    const summary = proj?.files?.find((f) => f.id === this.fileId);
    if (!summary) {
      this.fileData = null;
      this.pageId = null;
      return;
    }
    const r = await fetch(`${summary.dataUrl}?t=${Date.now()}`, { cache: "no-store" });
    if (!r.ok) return;
    this.fileData = await r.json();

    if (focus?.page && this.fileData.pages.some((p) => p.id === focus.page)) {
      this.pageId = focus.page;
    } else if (!this.pageId || !this.fileData.pages.some((p) => p.id === this.pageId)) {
      this.pageId = this.fileData.pages[0]?.id || null;
    }

    if (focus?.frame) {
      this.selFrameId = focus.frame;
      this.emit("focus-frame", { frameId: focus.frame });
    }
  }

  async selectProject(projectId) {
    this.projectId = projectId;
    const proj = this.project;
    this.fileId = proj?.files?.[0]?.id || null;
    this.pageId = null;
    this.selFrameId = null;
    this.openThreadId = null;
    this.draftPin = null;
    await this.loadActiveFile();
    this.emit("change");
    this.emit("fit-all");
  }

  async selectFile(fileId) {
    this.fileId = fileId;
    this.pageId = null;
    this.selFrameId = null;
    this.openThreadId = null;
    this.draftPin = null;
    await this.loadActiveFile();
    this.emit("change");
    this.emit("fit-all");
  }

  selectPage(pageId) {
    if (this.pageId === pageId) return;
    this.pageId = pageId;
    this.selFrameId = null;
    this.openThreadId = null;
    this.draftPin = null;
    this.emit("change");
    this.emit("fit-all");
  }

  setTool(tool) {
    this.tool = tool;
    if (tool !== "comment") this.draftPin = null;
    this.emit("change");
  }

  setSideOpen(open) {
    this.sideOpen = open;
    this.syncLayoutClasses();
    this.emit("change");
  }

  setCommentsOpen(open) {
    this.commentsOpen = open;
    const el = document.querySelector("nigma-comments");
    if (el) el.hidden = !open;
    this.syncLayoutClasses();
    this.emit("change");
  }

  syncLayoutClasses() {
    const app = document.getElementById("app");
    if (!app) return;
    app.classList.toggle("side-off", !this.sideOpen);
    const narrow = window.innerWidth <= 720;
    app.classList.toggle("drawer-open", narrow && (this.sideOpen || this.commentsOpen));
  }

  async sendReq(op, payload, timeoutMs = 15000) {
    if (!S || !this.meta.instance) {
      throw new Error("Worker is not connected.");
    }
    const id = rid();
    const attempt = () =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          this.pendingReqs.delete(id);
          reject(new Error(`Request timed out (${op}).`));
        }, timeoutMs);
        this.pendingReqs.set(id, { resolve, reject, timer });
        S.pub("nigma.req", { id, to: this.meta.instance, op, payload }).catch((err) => {
          clearTimeout(timer);
          this.pendingReqs.delete(id);
          reject(err);
        });
      });

    try {
      return await attempt();
    } catch (err) {
      if (op !== "export" && String(err).includes("timed out")) {
        return await attempt();
      }
      throw err;
    }
  }

  async downloadBlob(url, filename) {
    const r = await fetch(url, { cache: "no-store" });
    if (!r.ok) throw new Error(`Download failed (${r.status})`);
    const blob = await r.blob();
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objUrl;
    a.download = filename || "export";
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objUrl), 5000);
  }
}

export const store = new NigmaStore();
