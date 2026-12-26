export type FrameKind = "html" | "svg" | "image";

export interface FrameJson {
  title?: string;
  w?: number;
  h?: number;
  x?: number;
  y?: number;
  kind?: FrameKind;
  from?: string;
  by?: string;
  updated_at?: string;
}

export interface ProjectJson {
  name?: string;
  description?: string;
}

export interface FileJson {
  name?: string;
  order?: string[];
}

export interface PageJson {
  name?: string;
  order?: string[];
}

export interface CommentMessage {
  id: string;
  from: string; // "user" | "agent" | session label
  text: string;
  at: string;
}

export interface CommentThread {
  id: string;
  page: string;
  frame: string | null;
  x: number;
  y: number;
  element?: {
    selector?: string;
    tag?: string;
    text?: string;
  };
  resolved: boolean;
  messages: CommentMessage[];
}

export type CommentEvent =
  | {
      op: "add";
      id: string;
      msgId: string;
      page: string;
      frame: string | null;
      x: number;
      y: number;
      element?: { selector?: string; tag?: string; text?: string };
      from: string;
      text: string;
      at: string;
    }
  | {
      op: "reply";
      id: string;
      msgId: string;
      from: string;
      text: string;
      at: string;
    }
  | { op: "resolve"; id: string; by: string; at: string }
  | { op: "reopen"; id: string; by: string; at: string }
  | { op: "delete"; id: string; by: string; at: string };

export interface CompiledFrameMeta {
  id: string;
  title: string;
  kind: FrameKind;
  w: number;
  h: number;
  x: number;
  y: number;
  hash: string;
  src: string;        // relative path under data/, e.g. data/f/<hash>.html
  thumb?: string;     // relative path under data/, e.g. data/t/<hash>.png
  sourcePath: string; // absolute path on disk
  from?: string;
  warnings: string[];
  error?: string;
}

export interface CompiledPageMeta {
  id: string;
  name: string;
  frames: CompiledFrameMeta[];
}

export interface CompiledFileData {
  id: string;        // "<project>/<file>"
  projectId: string;
  projectName: string;
  fileId: string;
  fileName: string;
  path: string;
  pages: CompiledPageMeta[];
  comments: CommentThread[];
  warnings: string[];
}

export interface FileSummary {
  id: string;        // "<project>/<file>"
  fileId: string;
  name: string;
  dataUrl: string;   // "data/files/<project>__<file>.json"
  pagesCount: number;
  framesCount: number;
  openComments: number;
  errorsCount: number;
}

export interface ProjectSummary {
  id: string;
  name: string;
  description?: string;
  path: string;
  files: FileSummary[];
}

export interface SessionInfo {
  id: string;
  name: string;
  cli: string;
  cwd: string;
  phase: string; // "idle" | "working" | "waiting" | "done"
}

export interface GlobalMeta {
  rev: number;
  instance: string;
  machine: string;
  nigmaHome: string;
  formats: string[];
  browser: {
    available: boolean;
    mode: string;
    error?: string;
  };
  sessions: SessionInfo[];
  projects: ProjectSummary[];
}

export interface NigmaReq {
  id: string;
  to: string;
  op: "comment" | "export" | "tell" | "ping";
  payload?: Record<string, unknown>;
}

export interface NigmaRes {
  id: string;
  to: string;
  ok: boolean;
  data?: unknown;
  error?: string;
}
