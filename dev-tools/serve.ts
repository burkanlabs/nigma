import { existsSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { DATA_DIR, PLUGIN_DIR, readMachineId } from "../src/config.ts";

const PORT = Number(process.env.NIGMA_DEV_PORT || 5311);
const MACHINE = readMachineId({ optional: true }) || "mch_dev";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".pdf": "application/pdf",
};

const DEV_SDK = `
(() => {
  const subs = [];
  window.sadeem = {
    plugin: 'nigma',
    machine: ${JSON.stringify(MACHINE)},
    theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
    async pub(topic, data) {
      await fetch('/.dev/pub', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ topic, data }),
      });
    },
    sub(target, fn) {
      const entry = { target, fn };
      subs.push(entry);
      return () => { const i = subs.indexOf(entry); if (i >= 0) subs.splice(i, 1); };
    },
    async get() { return null; },
    async list() { return []; },
    async set() {},
    async rm() {},
  };
  const es = new EventSource('/.dev/events');
  es.onmessage = (e) => {
    try {
      const ev = JSON.parse(e.data);
      for (const s of subs) {
        const prefix = s.target.endsWith('*') ? s.target.slice(0, -1) : null;
        if (prefix ? ev.topic.startsWith(prefix) : ev.topic === s.target) s.fn(ev);
      }
    } catch {}
  };
})();
`;

const clients = new Set<ReadableStreamDefaultController<Uint8Array>>();
const enc = new TextEncoder();

// Forward live sadeem events to SSE dev clients
const subProc = Bun.spawn(["sadeem", "sub", "nigma.*"], {
  stdout: "pipe",
  stderr: "ignore",
});
(async () => {
  const reader = subProc.stdout.getReader();
  const dec = new TextDecoder();
  let buf = "";
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (line) {
        const msg = enc.encode(`data: ${line}\n\n`);
        for (const c of clients) {
          try { c.enqueue(msg); } catch { clients.delete(c); }
        }
      }
      nl = buf.indexOf("\n");
    }
  }
})();

Bun.serve({
  port: PORT,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/.sadeem/sdk.js") {
      return new Response(DEV_SDK, { headers: { "content-type": "application/javascript" } });
    }
    if (url.pathname === "/.dev/events") {
      let ctrl!: ReadableStreamDefaultController<Uint8Array>;
      const stream = new ReadableStream<Uint8Array>({
        start(c) { ctrl = c; clients.add(c); },
        cancel() { clients.delete(ctrl); },
      });
      return new Response(stream, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      });
    }
    if (url.pathname === "/.dev/pub" && req.method === "POST") {
      const body = (await req.json()) as { topic: string; data?: unknown };
      const args = ["pub", body.topic];
      if (body.data !== undefined) args.push(JSON.stringify(body.data));
      const p = Bun.spawn(["sadeem", ...args], { stdout: "ignore", stderr: "ignore" });
      await p.exited;
      return Response.json({ ok: true });
    }

    const rel = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
    // As Sadeem does: `data/` is the data folder of the plugin, which is not in the plugin folder.
    const root = rel.startsWith("data/") ? DATA_DIR : PLUGIN_DIR;
    const full = root === DATA_DIR ? join(DATA_DIR, rel.slice("data/".length)) : join(PLUGIN_DIR, rel);
    if (!full.startsWith(root) || !existsSync(full)) {
      return new Response("Not found", { status: 404 });
    }
    const ext = extname(full).toLowerCase();
    return new Response(readFileSync(full), {
      headers: {
        "content-type": MIME[ext] || "application/octet-stream",
        "cache-control": "no-store",
      },
    });
  },
});

console.log(`[nigma-dev] http://127.0.0.1:${PORT}/ (machine=${MACHINE})`);
