import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from "node:fs";
import { join, relative, resolve } from "node:path";
import { checkBrowser, type BrowserStatus } from "./browser.ts";
import { buildProjectContext, compileFrame } from "./compiler.ts";
import {
  DATA_DIR,
  EXPORTS_DIR,
  FILES_CACHE_DIR,
  FRAMES_CACHE_DIR,
  NIGMA_HOME,
  readMachineId,
  THUMBS_CACHE_DIR,
} from "./config.ts";
import { exportFrame, exportPagePdf, sweepExports, type ExportFormat } from "./exporter.ts";
import {
  appendCommentEvent,
  discoverLibrary,
  ensureSeededLibrary,
  findCommentsPathByThreadId,
  findCommentsPathForTarget,
  loadFileComments,
  resolveRealPathSafe,
  type DiscoveredFile,
  type DiscoveredProject,
} from "./library.ts";
import {
  listAgentSessions,
  promptAgentSession,
  sadeemPub,
  subscribeEvents,
  type SadeemEvent,
} from "./sadeem.ts";
import type {
  CompiledFileData,
  CompiledFrameMeta,
  CompiledPageMeta,
  FileSummary,
  GlobalMeta,
  NigmaReq,
  NigmaRes,
  ProjectSummary,
  SessionInfo,
} from "./types.ts";

const FRAME_GAP = 80;

export function atomicWrite(targetPath: string, content: string | Buffer): void {
  mkdirSync(resolve(targetPath, ".."), { recursive: true });
  const tmp = `${targetPath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, content);
  renameSync(tmp, targetPath);
}

export function fileCacheKey(projectId: string, fileId: string): string {
  return `${projectId}__${fileId}.json`;
}

export class NigmaWorker {
  readonly instance = randomBytes(16).toString("hex");
  readonly machine: string;
  readonly rootDir: string;
  readonly dataDir: string;
  readonly framesCacheDir: string;
  readonly thumbsCacheDir: string;
  readonly filesCacheDir: string;
  readonly exportsDir: string;
  rev = 0;
  browserStatus: BrowserStatus = { available: false, mode: "none" };
  sessions: SessionInfo[] = [];

  private projects: DiscoveredProject[] = [];
  private compiledFiles = new Map<string, CompiledFileData>();
  private compiledHtmlByHash = new Map<string, string>();
  private watchers: FSWatcher[] = [];
  private subs: Array<{ stop: () => void }> = [];
  private stopped = false;
  private rebuildTimer: ReturnType<typeof setTimeout> | null = null;
  private sessionTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: { machine?: string; rootDir?: string; dataDir?: string } = {}) {
    this.machine = opts.machine ?? readMachineId();
    this.rootDir = opts.rootDir ?? NIGMA_HOME;
    this.dataDir = opts.dataDir ?? DATA_DIR;
    this.framesCacheDir = join(this.dataDir, "f");
    this.thumbsCacheDir = join(this.dataDir, "t");
    this.filesCacheDir = join(this.dataDir, "files");
    this.exportsDir = join(this.dataDir, "exports");
  }

  async start(): Promise<void> {
    mkdirSync(this.framesCacheDir, { recursive: true });
    mkdirSync(this.thumbsCacheDir, { recursive: true });
    mkdirSync(this.filesCacheDir, { recursive: true });
    mkdirSync(this.exportsDir, { recursive: true });

    ensureSeededLibrary(this.rootDir);

    // Build immediately so the canvas is ready in < 50 ms
    this.rebuildAll();
    this.writeMeta();
    await sadeemPub("nigma.changed", { rev: this.rev });

    this.setupWatchers();
    this.setupSubscriptions();

    // Probe browser and sessions in the background without blocking startup
    const [browserStatus, sessions] = await Promise.all([
      checkBrowser(),
      listAgentSessions(),
    ]);
    this.browserStatus = browserStatus;
    this.sessions = sessions;
    this.rev += 1;
    this.writeMeta();
    await sadeemPub("nigma.changed", { rev: this.rev });

    console.log(
      `[nigma] ready machine=${this.machine} instance=${this.instance.slice(0, 8)} root=${this.rootDir} browser=${this.browserStatus.available ? this.browserStatus.mode : "none"}`
    );
  }

  stop(): void {
    this.stopped = true;
    if (this.rebuildTimer) clearTimeout(this.rebuildTimer);
    if (this.sessionTimer) clearTimeout(this.sessionTimer);
    for (const w of this.watchers) {
      try { w.close(); } catch { /* ignore */ }
    }
    this.watchers = [];
    for (const s of this.subs) {
      try { s.stop(); } catch { /* ignore */ }
    }
    this.subs = [];
  }

  rebuildAll(): void {
    this.projects = discoverLibrary(this.rootDir);
    const activeHashes = new Set<string>();
    const activeFileKeys = new Set<string>();

    for (const proj of this.projects) {
      const ctx = buildProjectContext(proj);
      for (const file of proj.files) {
        const compiled = this.compileFile(proj, file, ctx, activeHashes);
        this.compiledFiles.set(file.id, compiled);
        const key = fileCacheKey(proj.id, file.fileId);
        activeFileKeys.add(key);
        atomicWrite(
          join(this.filesCacheDir, key),
          JSON.stringify(compiled)
        );
      }
    }

    // Remove deleted files from memory
    for (const id of Array.from(this.compiledFiles.keys())) {
      const [pid, fid] = id.split("/");
      if (!pid || !fid || !activeFileKeys.has(fileCacheKey(pid, fid))) {
        this.compiledFiles.delete(id);
      }
    }

    // Sweep stale frame HTML cache and file JSON cache
    this.sweepCache(this.framesCacheDir, activeHashes, ".html");
    this.sweepFileJsonCache(activeFileKeys);
    sweepExports(this.exportsDir);
    this.rev += 1;
  }

  private compileFile(
    proj: DiscoveredProject,
    file: DiscoveredFile,
    ctx: ReturnType<typeof buildProjectContext>,
    activeHashes: Set<string>
  ): CompiledFileData {
    const pages: CompiledPageMeta[] = [];
    for (const pg of file.pages) {
      const compiledFrames: CompiledFrameMeta[] = [];
      let cursorX = 0;
      for (const fr of pg.frames) {
        const res = compileFrame(fr, ctx, cursorX, 0);
        // If frame uses auto layout (no explicit x in frame.json), advance cursor
        if (typeof fr.frameJson.x !== "number") {
          cursorX = res.meta.x + res.meta.w + FRAME_GAP;
        }
        activeHashes.add(res.meta.hash);
        const frameFile = join(this.framesCacheDir, `${res.meta.hash}.html`);
        if (!existsSync(frameFile)) {
          atomicWrite(frameFile, res.html);
        }
        this.compiledHtmlByHash.set(res.meta.hash, res.html);

        // Attach cached PNG thumbnail if available (e.g. from nigma capture/render)
        const thumbPath = join(fr.dirPath, ".thumb.png");
        if (existsSync(thumbPath)) {
          const cachedThumb = join(this.thumbsCacheDir, `${res.meta.hash}.png`);
          if (!existsSync(cachedThumb)) {
            atomicWrite(cachedThumb, readFileSync(thumbPath));
          }
          res.meta.thumb = `data/t/${res.meta.hash}.png`;
        }

        compiledFrames.push(res.meta);
      }
      pages.push({
        id: pg.id,
        name: pg.name,
        frames: compiledFrames,
      });
    }

    const comments = loadFileComments(file);
    return {
      id: file.id,
      projectId: proj.id,
      projectName: proj.name,
      fileId: file.fileId,
      fileName: file.name,
      path: file.dirPath,
      pages,
      comments,
      warnings: [...ctx.warnings],
    };
  }

  private sweepCache(dir: string, keepHashes: Set<string>, ext: string): void {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(ext)) continue;
      const hash = name.slice(0, -ext.length);
      if (!keepHashes.has(hash)) {
        try { unlinkSync(join(dir, name)); } catch { /* ignore */ }
        this.compiledHtmlByHash.delete(hash);
      }
    }
  }

  private sweepFileJsonCache(keepKeys: Set<string>): void {
    if (!existsSync(this.filesCacheDir)) return;
    for (const name of readdirSync(this.filesCacheDir)) {
      if (name.endsWith(".json") && !keepKeys.has(name)) {
        try { unlinkSync(join(this.filesCacheDir, name)); } catch { /* ignore */ }
      }
    }
  }

  writeMeta(): GlobalMeta {
    const projectSummaries: ProjectSummary[] = this.projects.map((p) => {
      const files: FileSummary[] = p.files.map((f) => {
        const compiled = this.compiledFiles.get(f.id);
        let framesCount = 0;
        let errorsCount = 0;
        for (const pg of compiled?.pages || []) {
          framesCount += pg.frames.length;
          errorsCount += pg.frames.filter((fr) => Boolean(fr.error)).length;
        }
        const openComments = (compiled?.comments || []).filter((c) => !c.resolved).length;
        return {
          id: f.id,
          fileId: f.fileId,
          name: f.name,
          dataUrl: `data/files/${fileCacheKey(p.id, f.fileId)}`,
          pagesCount: compiled?.pages.length || 0,
          framesCount,
          openComments,
          errorsCount,
        };
      });
      return {
        id: p.id,
        name: p.name,
        description: p.description,
        path: p.dirPath,
        files,
      };
    });

    const formats = this.browserStatus.available
      ? ["png", "pdf", "svg", "html"]
      : ["html", "svg"];

    const meta: GlobalMeta = {
      rev: this.rev,
      instance: this.instance,
      machine: this.machine,
      nigmaHome: this.rootDir,
      formats,
      browser: {
        available: this.browserStatus.available,
        mode: this.browserStatus.mode,
        error: this.browserStatus.error,
      },
      sessions: this.sessions,
      projects: projectSummaries,
    };

    atomicWrite(join(this.dataDir, "meta.json"), JSON.stringify(meta, null, 2));
    return meta;
  }

  private scheduleRebuild(): void {
    if (this.stopped) return;
    if (this.rebuildTimer) clearTimeout(this.rebuildTimer);
    this.rebuildTimer = setTimeout(() => {
      this.rebuildTimer = null;
      if (this.stopped) return;
      this.rebuildAll();
      this.writeMeta();
      void sadeemPub("nigma.changed", { rev: this.rev });
    }, 120);
  }

  private setupWatchers(): void {
    const watchedRoots = new Set<string>();
    const addWatch = (dir: string) => {
      const real = resolveRealPathSafe(dir);
      if (watchedRoots.has(real) || !existsSync(real)) return;
      watchedRoots.add(real);
      try {
        const w = watch(real, { recursive: true }, (_ev, filename) => {
          if (!filename) return;
          if (filename.includes(".tmp.") || filename.includes(".git/")) return;
          this.scheduleRebuild();
        });
        this.watchers.push(w);
      } catch (err) {
        console.error(`[nigma] watch failed for ${real}:`, err);
      }
    };

    addWatch(this.rootDir);
    // Also watch any symlinked project folders inside ~/nigma/
    for (const p of this.projects) {
      addWatch(p.dirPath);
    }
  }

  private setupSubscriptions(): void {
    // 1. Nigma plugin events
    this.subs.push(
      subscribeEvents(
        "nigma.*",
        (ev) => void this.handleNigmaEvent(ev),
        () => this.stopped
      )
    );

    // 2. Event-driven Sadeem session tracking (no 5-second polling!)
    this.subs.push(
      subscribeEvents(
        "session.*",
        (ev) => {
          if (ev.machine && ev.machine !== this.machine) return;
          if (this.sessionTimer) clearTimeout(this.sessionTimer);
          this.sessionTimer = setTimeout(async () => {
            this.sessionTimer = null;
            this.sessions = await listAgentSessions();
            this.rev += 1;
            this.writeMeta();
            await sadeemPub("nigma.changed", { rev: this.rev });
          }, 200);
        },
        () => this.stopped
      )
    );
  }

  async handleNigmaEvent(ev: SadeemEvent): Promise<void> {
    // Security: always enforce machine boundary
    if (ev.machine !== this.machine) return;

    if (ev.topic === "nigma.open") {
      const data = (ev.data || {}) as {
        project?: string;
        file?: string;
        page?: string;
        frame?: string;
        path?: string;
      };
      this.rebuildAll();
      this.writeMeta();
      const focus = this.resolveFocus(data);
      await sadeemPub("nigma.changed", { rev: this.rev, focus });
      return;
    }

    if (ev.topic === "nigma.req") {
      const req = ev.data as NigmaReq | undefined;
      if (!req || typeof req.id !== "string" || req.to !== this.instance) {
        return; // Ignore requests for other instances or forged without random nonce
      }
      const res = await this.handleReq(req);
      await sadeemPub("nigma.res", res);
    }
  }

  private resolveFocus(data: {
    project?: string;
    file?: string;
    page?: string;
    frame?: string;
    path?: string;
  }): { fileId?: string; page?: string; frame?: string } | undefined {
    if (data.project && data.file) {
      return {
        fileId: `${data.project}/${data.file}`,
        page: data.page,
        frame: data.frame,
      };
    }
    if (data.path) {
      const abs = resolveRealPathSafe(data.path);
      const root = resolveRealPathSafe(this.rootDir);
      const rel = relative(root, abs);
      if (!rel.startsWith("..")) {
        const parts = rel.split("/").filter(Boolean);
        if (parts.length >= 2) {
          return {
            fileId: `${parts[0]}/${parts[1]}`,
            page: parts[2],
            frame: parts[3],
          };
        }
      }
    }
    return undefined;
  }

  async handleReq(req: NigmaReq): Promise<NigmaRes> {
    const reply = (ok: boolean, data?: unknown, error?: string): NigmaRes => ({
      id: req.id,
      to: this.instance,
      ok,
      ...(data !== undefined ? { data } : {}),
      ...(error ? { error } : {}),
    });

    try {
      const p = (req.payload || {}) as Record<string, unknown>;

      if (req.op === "ping") {
        return reply(true, { rev: this.rev });
      }

      if (req.op === "comment") {
        return await this.handleCommentOp(p, reply);
      }

      if (req.op === "export") {
        return await this.handleExportOp(p, reply);
      }

      if (req.op === "tell") {
        return await this.handleTellOp(p, reply);
      }

      return reply(false, undefined, `Unknown op: ${req.op}`);
    } catch (err) {
      return reply(false, undefined, err instanceof Error ? err.message : String(err));
    }
  }

  private async handleCommentOp(
    p: Record<string, unknown>,
    reply: (ok: boolean, data?: unknown, error?: string) => NigmaRes
  ): Promise<NigmaRes> {
    const fileId = String(p.fileId || "");
    const action = String(p.action || "");
    const threadId = String(p.threadId || "");
    const file = this.findDiscoveredFile(fileId);
    if (!file) return reply(false, undefined, `File not found: ${fileId}`);

    const now = new Date().toISOString();

    if (action === "add") {
      const page = String(p.page || "");
      const frame = p.frame ? String(p.frame) : null;
      const text = String(p.text || "").trim();
      if (!text) return reply(false, undefined, "Comment text is empty.");
      const targetPath = findCommentsPathForTarget(file, page, frame);
      if (!targetPath) return reply(false, undefined, "Target page/frame not found.");
      const element = p.element as { selector?: string; tag?: string; text?: string } | undefined;
      appendCommentEvent(targetPath, {
        op: "add",
        id: threadId || randomBytes(4).toString("hex"),
        msgId: randomBytes(4).toString("hex"),
        page,
        frame,
        x: Number(p.x) || 0,
        y: Number(p.y) || 0,
        ...(element ? { element } : {}),
        from: "user",
        text,
        at: now,
      });
    } else if (action === "reply") {
      const text = String(p.text || "").trim();
      if (!text) return reply(false, undefined, "Reply text is empty.");
      const targetPath = findCommentsPathByThreadId(file, threadId);
      if (!targetPath) return reply(false, undefined, `Thread not found: ${threadId}`);
      appendCommentEvent(targetPath, {
        op: "reply",
        id: threadId,
        msgId: randomBytes(4).toString("hex"),
        from: "user",
        text,
        at: now,
      });
    } else if (action === "resolve" || action === "reopen" || action === "delete") {
      const targetPath = findCommentsPathByThreadId(file, threadId);
      if (!targetPath) return reply(false, undefined, `Thread not found: ${threadId}`);
      appendCommentEvent(targetPath, {
        op: action,
        id: threadId,
        by: "user",
        at: now,
      });
    } else {
      return reply(false, undefined, `Unknown comment action: ${action}`);
    }

    this.rebuildAll();
    this.writeMeta();
    await sadeemPub("nigma.changed", { rev: this.rev, fileId });
    return reply(true, { rev: this.rev });
  }

  private async handleExportOp(
    p: Record<string, unknown>,
    reply: (ok: boolean, data?: unknown, error?: string) => NigmaRes
  ): Promise<NigmaRes> {
    const fileId = String(p.fileId || "");
    const pageId = String(p.page || "");
    const frameId = p.frame ? String(p.frame) : null;
    const format = String(p.format || "png") as ExportFormat;

    const compiled = this.compiledFiles.get(fileId);
    if (!compiled) return reply(false, undefined, `File not found: ${fileId}`);
    const page = compiled.pages.find((pg) => pg.id === pageId);
    if (!page) return reply(false, undefined, `Page not found: ${pageId}`);

    if (!frameId && format === "pdf") {
      const items = page.frames
        .map((fr) => ({
          meta: fr,
          html: this.compiledHtmlByHash.get(fr.hash) || "",
        }))
        .filter((i) => Boolean(i.html));
      const res = await exportPagePdf(
        compiled.projectId,
        compiled.fileId,
        page.id,
        items
      );
      return reply(true, res);
    }

    const frame = frameId
      ? page.frames.find((fr) => fr.id === frameId)
      : page.frames[0];
    if (!frame) return reply(false, undefined, "Frame not found.");
    const html = this.compiledHtmlByHash.get(frame.hash);
    if (!html) return reply(false, undefined, "Compiled frame HTML missing.");

    const res = await exportFrame(
      compiled.projectId,
      compiled.fileId,
      frame,
      html,
      format
    );
    return reply(true, res);
  }

  private async handleTellOp(
    p: Record<string, unknown>,
    reply: (ok: boolean, data?: unknown, error?: string) => NigmaRes
  ): Promise<NigmaRes> {
    const fileId = String(p.fileId || "");
    const sessionId = String(p.sessionId || "");
    const force = Boolean(p.force);

    this.sessions = await listAgentSessions();
    const session = this.sessions.find((s) => s.id === sessionId);
    if (!session) {
      return reply(false, undefined, "Selected agent session is not running.");
    }
    if (session.phase === "working" && !force) {
      return reply(
        false,
        { busy: true, session },
        `${session.name} is busy right now. Pick another session or send anyway.`
      );
    }

    const [projectId, fId] = fileId.split("/");
    if (!projectId || !fId) {
      return reply(false, undefined, `Invalid fileId: ${fileId}`);
    }
    const res = await promptAgentSession(session.id, projectId, fId);
    return res.ok
      ? reply(true, { session: session.name })
      : reply(false, undefined, res.error || "Failed to prompt agent.");
  }

  private findDiscoveredFile(fileId: string): DiscoveredFile | null {
    for (const p of this.projects) {
      for (const f of p.files) {
        if (f.id === fileId) return f;
      }
    }
    return null;
  }
}

if (import.meta.main) {
  const worker = new NigmaWorker();
  const shutdown = () => {
    worker.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  worker.start().catch((err) => {
    console.error("[nigma] fatal:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
