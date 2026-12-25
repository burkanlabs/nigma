#!/usr/bin/env python3
"""Development only. Serves the plugin folder with a small copy of the host:
`/.sadeem/sdk.js` (the `window.sadeem` object), an event bus and state in memory.
It also starts `worker.py` of the plugin with the fake `sadeem` CLI of this folder.
The real host gives `/.sadeem/sdk.js`; nothing here ships to it.

    python3 dev-tools/serve.py [port]   # then open http://127.0.0.1:<port>/
    NIGMA_DEV_SESSIONS=/path/sessions.json # what `sadeem session ls --json` prints
"""
import json
import os
import queue
import subprocess
import sys
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.realpath(os.environ.get("NIGMA_DEV_ROOT") or os.path.dirname(HERE))
PORT = int(sys.argv[1]) if len(sys.argv) > 1 else 5311


def machine_name():
    """As in `worker.py`: the worker obeys only the events of its machine."""
    try:
        with open(os.path.expanduser("~/.sadeem/machine.id"), encoding="utf-8") as f:
            return f.read().strip()[:80]
    except OSError:
        return os.uname().nodename


MACHINE = machine_name()

subs = set()
state = {}
lock = threading.Lock()

SDK = r"""
(() => {
  const handlers = new Set();
  const es = new EventSource('/__bus/sub');
  es.onmessage = (m) => {
    const ev = JSON.parse(m.data);
    for (const h of handlers) {
      if (ev.topic === h.t || (h.t.endsWith('.') && ev.topic.startsWith(h.t)) || h.t === '') {
        try { h.fn(ev); } catch (e) { console.error(e); }
      }
    }
  };
  const post = (path, body) => fetch(path, { method: 'POST', body: JSON.stringify(body) }).then((r) => r.json());
  window.sadeem = {
    plugin: 'nigma',
    dev: true,
    machine: 'mch_dev',
    pub: (topic, data) => post('/__bus/pub', { topic, data: data === undefined ? {} : data, origin: 'device', device: 'dev_browser' }).then(() => {}),
    sub: (t, fn) => { const h = { t, fn }; handlers.add(h); return () => handlers.delete(h); },
    get: (key) => post('/__bus/state', { op: 'get', key }).then((r) => r.value),
    list: (prefix) => post('/__bus/state', { op: 'list', prefix: prefix || '' }).then((r) => r.entries),
    set: (key, value) => post('/__bus/state', { op: 'set', key, value }).then(() => {}),
    rm: (key) => post('/__bus/state', { op: 'rm', key }).then(() => {}),
  };
})();
"""


def publish(ev):
    ev.setdefault("at", time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime()))
    ev.setdefault("machine", MACHINE)
    line = json.dumps(ev, separators=(",", ":"))
    with lock:
        for q in list(subs):
            q.put(line)


class Handler(SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def __init__(self, *a, **kw):
        super().__init__(*a, directory=ROOT, **kw)

    def log_message(self, *a):
        pass

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def send_body(self, body, kind="application/json"):
        raw = body.encode() if isinstance(body, str) else body
        self.send_response(200)
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        url = urlparse(self.path)
        if url.path == "/.sadeem/sdk.js":
            return self.send_body(SDK, "text/javascript")
        if url.path == "/__bus/sub":
            prefix = parse_qs(url.query).get("prefix", [""])[0]
            plain = "plain" in parse_qs(url.query)
            q = queue.Queue()
            with lock:
                subs.add(q)
            self.send_response(200)
            self.send_header("Content-Type", "text/plain" if plain else "text/event-stream")
            self.send_header("Connection", "close")
            self.end_headers()
            try:
                while True:
                    try:
                        line = q.get(timeout=15)
                    except queue.Empty:
                        self.wfile.write(b"\n" if plain else b": ping\n\n")
                        self.wfile.flush()
                        continue
                    topic = json.loads(line)["topic"]
                    if prefix and not (topic == prefix or (prefix.endswith(".") and topic.startswith(prefix))):
                        continue
                    self.wfile.write((line + "\n").encode() if plain else ("data: " + line + "\n\n").encode())
                    self.wfile.flush()
            except OSError:
                pass
            finally:
                with lock:
                    subs.discard(q)
            return
        if url.path.startswith("/worker.py") or "/." in url.path:
            return self.send_error(404)
        return super().do_GET()

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
        if self.path == "/__bus/pub":
            publish(body)
            return self.send_body('{"ok":true}')
        if self.path == "/__bus/state":
            op, key = body.get("op"), body.get("key")
            now = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
            if op == "set":
                state[key] = (body.get("value"), now)
                publish({"topic": "state." + key, "data": {"key": key, "value": body.get("value"), "updated_at": now}})
            elif op == "rm":
                state.pop(key, None)
                publish({"topic": "state." + key, "data": {"key": key, "value": None, "updated_at": now}})
            elif op == "list":
                p = body.get("prefix") or ""
                return self.send_body(json.dumps({"entries": [{"key": k, "value": v[0], "updated_at": v[1]} for k, v in state.items() if k.startswith(p)]}))
            return self.send_body(json.dumps({"value": state.get(key, (None,))[0]}))
        self.send_error(404)


def main():
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    server.daemon_threads = True
    env = dict(os.environ, SADEEM_PLUGIN="nigma", SADEEM_PLUGIN_DIR=ROOT,
               NIGMA_DEV_BUS="http://127.0.0.1:%d" % PORT, PATH=HERE + os.pathsep + os.environ.get("PATH", ""))
    worker = None
    if os.environ.get("NIGMA_DEV_NO_WORKER") != "1":
        worker = subprocess.Popen([sys.executable, os.path.join(ROOT, "worker.py")], cwd=ROOT, env=env)
    print("Nigma dev: http://127.0.0.1:%d/" % PORT, flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        if worker:
            worker.terminate()
            worker.wait(5)


if __name__ == "__main__":
    import signal
    signal.signal(signal.SIGTERM, lambda *_: (_ for _ in ()).throw(KeyboardInterrupt()))
    main()
