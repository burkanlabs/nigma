import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { LIMITS, NIGMA_HOME, SAMPLE_DIR } from "./config.ts";
import type {
  CommentEvent,
  CommentThread,
  FileJson,
  FrameJson,
  FrameKind,
  PageJson,
  ProjectJson,
} from "./types.ts";

const RESERVED_DIRS = new Set([
  "fonts",
  "assets",
  "components",
  "exports",
  ".git",
  ".comments",
  "node_modules",
]);

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const FRAME_EXTS = new Set([".html", ".htm", ".svg", ...IMAGE_EXTS]);

export interface DiscoveredFrame {
  id: string;
  dirPath: string;        // folder for folder-frame, or page dir for single-file frame
  isFolderFrame: boolean;
  entryFile: string;      // absolute path to index.html / index.svg / 01-home.html / etc.
  kind: FrameKind;
  frameJson: FrameJson;
  commentsPath: string;   // append-only comments.jsonl
}

export interface DiscoveredPage {
  id: string;
  name: string;
  dirPath: string;
  frames: DiscoveredFrame[];
  canvasCommentsPath: string; // page-level canvas comments (frame === null)
}

export interface DiscoveredFile {
  id: string;        // "<projectId>/<fileId>"
  projectId: string;
  fileId: string;
  name: string;
  dirPath: string;
  pages: DiscoveredPage[];
}

export interface DiscoveredProject {
  id: string;
  name: string;
  description?: string;
  dirPath: string;
  tokensPath: string | null;
  fontsDir: string | null;
  assetsDir: string | null;
  componentsDir: string | null;
  files: DiscoveredFile[];
}

export function cleanDisplayName(raw: string): string {
  const stripped = raw.replace(/^\d+[-_\s]+/, "").replace(/[-_]+/g, " ").trim();
  if (!stripped) return raw;
  return stripped.charAt(0).toUpperCase() + stripped.slice(1);
}

export function safeId(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "item";
}

function readJsonSafe<T>(filePath: string): T | null {
  if (!existsSync(filePath)) return null;
  try {
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function listSortedDirs(dirPath: string, order?: string[]): string[] {
  if (!existsSync(dirPath)) return [];
  const entries = readdirSync(dirPath, { withFileTypes: true })
    .filter((d) => {
      if (d.name.startsWith(".") || RESERVED_DIRS.has(d.name)) return false;
      const full = join(dirPath, d.name);
      return d.isDirectory() || (d.isSymbolicLink() && isDir(full));
    })
    .map((d) => d.name);

  if (order && order.length > 0) {
    const rank = new Map(order.map((n, i) => [n, i]));
    return entries.sort((a, b) => {
      const ra = rank.get(a);
      const rb = rank.get(b);
      if (ra !== undefined && rb !== undefined) return ra - rb;
      if (ra !== undefined) return -1;
      if (rb !== undefined) return 1;
      return a.localeCompare(b, undefined, { numeric: true });
    });
  }
  return entries.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
}

function detectKind(filePath: string): FrameKind {
  const ext = extname(filePath).toLowerCase();
  if (ext === ".svg") return "svg";
  if (IMAGE_EXTS.has(ext)) return "image";
  return "html";
}

function findFolderFrameEntry(frameDir: string): string | null {
  const candidates = [
    "index.html",
    "index.htm",
    "index.svg",
    "index.png",
    "index.jpg",
    "index.jpeg",
    "index.webp",
  ];
  for (const c of candidates) {
    const p = join(frameDir, c);
    if (isFile(p)) return p;
  }
  // Fallback: first matching frame file in the folder
  const files = readdirSync(frameDir).sort();
  for (const f of files) {
    if (f.startsWith(".")) continue;
    if (FRAME_EXTS.has(extname(f).toLowerCase())) {
      const p = join(frameDir, f);
      if (isFile(p)) return p;
    }
  }
  return null;
}

function discoverPage(pageDir: string, pageId: string): DiscoveredPage {
  const pageJson = readJsonSafe<PageJson>(join(pageDir, "page.json")) || {};
  const name = pageJson.name || cleanDisplayName(pageId);
  const frames: DiscoveredFrame[] = [];

  const rawEntries = readdirSync(pageDir, { withFileTypes: true }).filter(
    (e) => !e.name.startsWith(".") && e.name !== "page.json" && e.name !== "comments.jsonl"
  );

  // Order entries by pageJson.order if present, else natural sort
  const rank = new Map((pageJson.order || []).map((n, i) => [n, i]));
  rawEntries.sort((a, b) => {
    const ra = rank.get(a.name);
    const rb = rank.get(b.name);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return a.name.localeCompare(b.name, undefined, { numeric: true });
  });

  for (const ent of rawEntries) {
    if (frames.length >= LIMITS.MAX_FRAMES_PER_PAGE) break;
    const full = join(pageDir, ent.name);
    const dir = ent.isDirectory() || (ent.isSymbolicLink() && isDir(full));
    if (dir && !RESERVED_DIRS.has(ent.name)) {
      const entry = findFolderFrameEntry(full);
      if (!entry) continue;
      const frameJson = readJsonSafe<FrameJson>(join(full, "frame.json")) || {};
      frames.push({
        id: ent.name,
        dirPath: full,
        isFolderFrame: true,
        entryFile: entry,
        kind: frameJson.kind || detectKind(entry),
        frameJson,
        commentsPath: join(full, "comments.jsonl"),
      });
    } else if (isFile(full) && FRAME_EXTS.has(extname(ent.name).toLowerCase())) {
      const id = ent.name;
      const commentsDir = join(pageDir, ".comments");
      frames.push({
        id,
        dirPath: pageDir,
        isFolderFrame: false,
        entryFile: full,
        kind: detectKind(full),
        frameJson: {},
        commentsPath: join(commentsDir, `${id}.jsonl`),
      });
    }
  }

  return {
    id: pageId,
    name,
    dirPath: pageDir,
    frames,
    canvasCommentsPath: join(pageDir, "comments.jsonl"),
  };
}

function discoverFile(
  projectId: string,
  fileDir: string,
  fileId: string
): DiscoveredFile {
  const fileJson = readJsonSafe<FileJson>(join(fileDir, "file.json")) || {};
  const name = fileJson.name || cleanDisplayName(fileId);
  const pageIds = listSortedDirs(fileDir, fileJson.order).slice(
    0,
    LIMITS.MAX_PAGES_PER_FILE
  );
  const pages: DiscoveredPage[] = [];
  for (const pid of pageIds) {
    pages.push(discoverPage(join(fileDir, pid), pid));
  }
  return {
    id: `${projectId}/${fileId}`,
    projectId,
    fileId,
    name,
    dirPath: fileDir,
    pages,
  };
}

export function discoverLibrary(rootDir = NIGMA_HOME): DiscoveredProject[] {
  if (!existsSync(rootDir)) return [];
  const projectIds = listSortedDirs(rootDir).slice(0, LIMITS.MAX_PROJECTS);
  const projects: DiscoveredProject[] = [];

  for (const pid of projectIds) {
    const projectDir = join(rootDir, pid);
    const projectJson =
      readJsonSafe<ProjectJson>(join(projectDir, "project.json")) || {};
    const tokensPath = isFile(join(projectDir, "tokens.css"))
      ? join(projectDir, "tokens.css")
      : null;
    const fontsDir = isDir(join(projectDir, "fonts"))
      ? join(projectDir, "fonts")
      : null;
    const assetsDir = isDir(join(projectDir, "assets"))
      ? join(projectDir, "assets")
      : null;
    const componentsDir = isDir(join(projectDir, "components"))
      ? join(projectDir, "components")
      : null;

    const fileIds = listSortedDirs(projectDir).slice(
      0,
      LIMITS.MAX_FILES_PER_PROJECT
    );
    const files: DiscoveredFile[] = [];
    for (const fid of fileIds) {
      files.push(discoverFile(pid, join(projectDir, fid), fid));
    }

    projects.push({
      id: pid,
      name: projectJson.name || cleanDisplayName(pid),
      description: projectJson.description,
      dirPath: projectDir,
      tokensPath,
      fontsDir,
      assetsDir,
      componentsDir,
      files,
    });
  }

  return projects;
}

// ---------- Append-only JSONL Comments ----------

export function readCommentEvents(jsonlPath: string): CommentEvent[] {
  if (!existsSync(jsonlPath)) return [];
  const raw = readFileSync(jsonlPath, "utf8");
  const events: CommentEvent[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed) as CommentEvent);
    } catch {
      // Ignore a single corrupted line so other threads stay intact
    }
  }
  return events;
}

export function reduceComments(events: CommentEvent[]): CommentThread[] {
  const map = new Map<string, CommentThread>();
  for (const ev of events) {
    if (ev.op === "add") {
      map.set(ev.id, {
        id: ev.id,
        page: ev.page,
        frame: ev.frame,
        x: ev.x,
        y: ev.y,
        element: ev.element,
        resolved: false,
        messages: [
          {
            id: ev.msgId || `${ev.id}-0`,
            from: ev.from,
            text: ev.text,
            at: ev.at,
          },
        ],
      });
    } else if (ev.op === "reply") {
      const th = map.get(ev.id);
      if (th) {
        th.messages.push({
          id: ev.msgId || `${ev.id}-${th.messages.length}`,
          from: ev.from,
          text: ev.text,
          at: ev.at,
        });
      }
    } else if (ev.op === "resolve") {
      const th = map.get(ev.id);
      if (th) th.resolved = true;
    } else if (ev.op === "reopen") {
      const th = map.get(ev.id);
      if (th) th.resolved = false;
    } else if (ev.op === "delete") {
      map.delete(ev.id);
    }
  }
  return Array.from(map.values());
}

export function loadFileComments(file: DiscoveredFile): CommentThread[] {
  const allEvents: CommentEvent[] = [];
  for (const page of file.pages) {
    allEvents.push(...readCommentEvents(page.canvasCommentsPath));
    for (const frame of page.frames) {
      allEvents.push(...readCommentEvents(frame.commentsPath));
    }
  }
  return reduceComments(allEvents);
}

export function appendCommentEvent(
  jsonlPath: string,
  ev: CommentEvent
): void {
  const dir = resolve(jsonlPath, "..");
  mkdirSync(dir, { recursive: true });
  appendFileSync(jsonlPath, JSON.stringify(ev) + "\n", "utf8");
}

export function findCommentsPathForTarget(
  file: DiscoveredFile,
  pageId: string,
  frameId: string | null
): string | null {
  const page = file.pages.find((p) => p.id === pageId);
  if (!page) return null;
  if (!frameId) return page.canvasCommentsPath;
  const frame = page.frames.find((f) => f.id === frameId);
  if (!frame) return null;
  return frame.commentsPath;
}

export function findCommentsPathByThreadId(
  file: DiscoveredFile,
  threadId: string
): string | null {
  for (const page of file.pages) {
    const canvasThreads = reduceComments(readCommentEvents(page.canvasCommentsPath));
    if (canvasThreads.some((t) => t.id === threadId)) return page.canvasCommentsPath;
    for (const frame of page.frames) {
      const frameThreads = reduceComments(readCommentEvents(frame.commentsPath));
      if (frameThreads.some((t) => t.id === threadId)) return frame.commentsPath;
    }
  }
  return null;
}

// ---------- Seeding ~/nigma/sample on first start ----------

export function ensureSeededLibrary(rootDir = NIGMA_HOME): void {
  if (existsSync(rootDir)) {
    const existing = readdirSync(rootDir).filter((n) => !n.startsWith("."));
    if (existing.length > 0) return;
  }
  mkdirSync(rootDir, { recursive: true });
  const sampleSrc = join(SAMPLE_DIR, "nigma");
  if (!existsSync(sampleSrc)) return;

  // Seed sample into ~/nigma/sample/product-design/<page>/<frame>/
  const projDir = join(rootDir, "sample");
  const fileDir = join(projDir, "product-design");
  mkdirSync(fileDir, { recursive: true });

  writeFileSync(
    join(projDir, "project.json"),
    JSON.stringify(
      {
        name: "Sample",
        description: "Starter design project in ~/nigma/sample",
      },
      null,
      2
    ) + "\n"
  );
  writeFileSync(
    join(projDir, "tokens.css"),
    `:root {\n  --brand: #1d4ed8;\n  --surface: #ffffff;\n  --ink: #111827;\n  --muted: #6b7280;\n}\n`
  );
  writeFileSync(
    join(fileDir, "file.json"),
    JSON.stringify({ name: "Product Design" }, null, 2) + "\n"
  );

  const pageDirs = readdirSync(sampleSrc, { withFileTypes: true }).filter((d) =>
    d.isDirectory()
  );
  for (const pd of pageDirs) {
    const srcPage = join(sampleSrc, pd.name);
    const dstPage = join(fileDir, pd.name);
    mkdirSync(dstPage, { recursive: true });
    for (const f of readdirSync(srcPage)) {
      const srcFile = join(srcPage, f);
      if (!isFile(srcFile)) continue;
      const ext = extname(f).toLowerCase();
      if (!FRAME_EXTS.has(ext)) continue;
      const frameId = basename(f, ext);
      const dstFrameDir = join(dstPage, frameId);
      mkdirSync(dstFrameDir, { recursive: true });
      const targetName = ext === ".svg" ? "index.svg" : "index.html";
      cpSync(srcFile, join(dstFrameDir, targetName));
      writeFileSync(
        join(dstFrameDir, "frame.json"),
        JSON.stringify({ title: cleanDisplayName(frameId) }, null, 2) + "\n"
      );
    }
  }

  // Migrate sample/nigma/comments.json into append-only comments.jsonl
  const oldComments = readJsonSafe<{
    comments: Array<{
      id: string;
      page: string;
      frame: string | null;
      x: number;
      y: number;
      resolved: boolean;
      messages: Array<{ from: string; text: string; at: string }>;
    }>;
  }>(join(sampleSrc, "comments.json"));

  if (oldComments?.comments) {
    for (const c of oldComments.comments) {
      const frameId = c.frame ? basename(c.frame, extname(c.frame)) : null;
      const targetPath = frameId
        ? join(fileDir, c.page, frameId, "comments.jsonl")
        : join(fileDir, c.page, "comments.jsonl");
      if (c.messages.length === 0) continue;
      const first = c.messages[0]!;
      appendCommentEvent(targetPath, {
        op: "add",
        id: c.id,
        msgId: `${c.id}-0`,
        page: c.page,
        frame: frameId,
        x: c.x,
        y: c.y,
        from: first.from,
        text: first.text,
        at: first.at,
      });
      for (let i = 1; i < c.messages.length; i++) {
        const m = c.messages[i]!;
        appendCommentEvent(targetPath, {
          op: "reply",
          id: c.id,
          msgId: `${c.id}-${i}`,
          from: m.from,
          text: m.text,
          at: m.at,
        });
      }
      if (c.resolved) {
        appendCommentEvent(targetPath, {
          op: "resolve",
          id: c.id,
          by: "user",
          at: first.at,
        });
      }
    }
  }
}

export function resolveRealPathSafe(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}
