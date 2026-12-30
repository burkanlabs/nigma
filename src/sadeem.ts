import { spawn } from "node:child_process";
import type { SessionInfo } from "./types.ts";

const AGENT_CLIS = new Set(["claude", "codex", "agy", "opencode"]);

export interface SadeemEvent {
  topic: string;
  machine?: string;
  device?: string;
  session?: string;
  data?: unknown;
}

export async function sadeemPub(
  topic: string,
  data?: unknown,
  retries = 2
): Promise<boolean> {
  const args = ["pub", topic];
  if (data !== undefined) args.push(JSON.stringify(data));

  for (let attempt = 0; attempt <= retries; attempt++) {
    const proc = Bun.spawn(["sadeem", ...args], {
      stdout: "ignore",
      stderr: "pipe",
    });
    const code = await proc.exited;
    if (code === 0) return true;
    if (attempt < retries) {
      await Bun.sleep(250 * (attempt + 1));
    }
  }
  return false;
}

export async function listAgentSessions(): Promise<SessionInfo[]> {
  try {
    const proc = Bun.spawn(["sadeem", "session", "ls", "--json"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    const text = await new Response(proc.stdout).text();
    const code = await proc.exited;
    if (code !== 0 || !text.trim()) return [];
    const parsed = JSON.parse(text);
    const list: Array<Record<string, unknown>> = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.sessions)
      ? parsed.sessions
      : [];

    return list
      .filter((s) => {
        const cli = String(s.cli || s.program || s.command || "").toLowerCase();
        return AGENT_CLIS.has(cli);
      })
      .map((s) => ({
        id: String(s.id || ""),
        name: String(s.name || s.title || s.cli || s.id || "agent"),
        cli: String(s.cli || s.program || "agent"),
        cwd: String(s.cwd || ""),
        phase: String(s.phase || "idle"),
      }))
      .filter((s) => Boolean(s.id));
  } catch {
    return [];
  }
}

export async function promptAgentSession(
  sessionId: string,
  projectId: string,
  fileId: string
): Promise<{ ok: boolean; error?: string }> {
  // Security: fixed safe prompt text with sanitized project/file identifiers only
  const safeTarget = `${projectId}/${fileId}`.replace(/[^a-zA-Z0-9._/-]/g, "");
  const message = `Open Nigma comments are waiting on ${safeTarget}. Run \`sadeem nigma comments ${safeTarget} --open\`, update the frames, reply with \`sadeem nigma reply\`, and run \`sadeem nigma render\` to verify.`;
  try {
    const proc = Bun.spawn(
      ["sadeem", "session", "write", sessionId, message],
      { stdout: "pipe", stderr: "pipe" }
    );
    const code = await proc.exited;
    if (code === 0) return { ok: true };
    const err = await new Response(proc.stderr).text();
    return { ok: false, error: err.trim() || `sadeem session write exited ${code}` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export function subscribeEvents(
  pattern: string,
  onEvent: (ev: SadeemEvent) => void,
  onStop?: () => boolean
): { stop: () => void } {
  let stopped = false;
  let child: ReturnType<typeof spawn> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const start = () => {
    if (stopped || (onStop && onStop())) return;
    child = spawn("sadeem", ["sub", pattern], {
      stdio: ["ignore", "pipe", "ignore"],
    });
    let buf = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf8");
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          try {
            onEvent(JSON.parse(line) as SadeemEvent);
          } catch {
            // ignore non-json line
          }
        }
        nl = buf.indexOf("\n");
      }
    });
    child.on("exit", () => {
      child = null;
      if (!stopped && !(onStop && onStop())) {
        timer = setTimeout(start, 1000);
      }
    });
  };

  start();

  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (child) {
        try { child.kill("SIGTERM"); } catch { /* ignore */ }
        child = null;
      }
    },
  };
}
