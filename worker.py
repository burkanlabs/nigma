#!/usr/bin/env python3
"""Nigma worker. Python 3 standard library only.

It finds Nigma documents (a `nigma/` folder in the working folder of a
session), copies what the page needs into `data/` of the plugin folder
(temp file, then rename) and publishes the small event `nigma.changed`.
It also writes comments next to the design and makes exports.
It opens no port: it talks only through the `sadeem` CLI and files.
"""
import base64
import hashlib
import html
import json
import mimetypes
import os
import queue
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time

PLUGIN_DIR = os.path.realpath(os.environ.get("SADEEM_PLUGIN_DIR") or os.path.dirname(os.path.abspath(__file__)))
DATA = os.path.join(PLUGIN_DIR, "data")
FRAMES = os.path.join(DATA, "f")
EXPORTS = os.path.join(DATA, "exports")
SADEEM = os.environ.get("NIGMA_SADEEM", "sadeem")
SAMPLE = os.path.join(PLUGIN_DIR, "sample", "nigma")

FRAME_EXT = (".html", ".htm", ".svg")
MAX_FRAME_BYTES = 2 * 1024 * 1024
MAX_ASSET_BYTES = 1024 * 1024
MAX_DOCS = 40
MAX_FRAMES = 400
GAP = 120          # space between frames in a row
ROW_GAP = 220      # space between rows (the titles need room)
ROW_WIDTH = 5600   # a row wraps after this width
POLL = 0.5         # seconds between scans of the documents
SESSIONS_EVERY = 5.0
SKIP_DIRS = ("exports", "node_modules")
# The agent CLIs that the daemon knows (daemon/src/adapters). Only such a session gets a prompt:
# `sadeem session prompt` types the text and presses Enter, and a shell would run it.
AGENTS = ("claude", "codex", "agy", "opencode")
SESSION_ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")



def machine_name():
    """The id of this machine if the daemon wrote it, else the host name."""
    try:
        with open(os.path.expanduser("~/.sadeem/machine.id"), encoding="utf-8") as f:
            return f.read().strip()[:80]
    except OSError:
        return os.uname().nodename


# Events go to all machines of the account. The worker obeys only those of this machine, and a page puts
# this value in `to`, so the worker of another copy of the folder does not obey.
MACHINE = machine_name()
INSTANCE = hashlib.sha1((MACHINE + "\n" + PLUGIN_DIR).encode()).hexdigest()[:12]

stop = threading.Event()
events = queue.Queue()
exports = queue.Queue(maxsize=4)
children = set()


def log(*parts):
    print("nigma:", *parts, flush=True)


# ---------- files ----------

def write_atomic(path, data):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    mode = "wb" if isinstance(data, bytes) else "w"
    fd, tmp = tempfile.mkstemp(prefix=".tmp-", dir=os.path.dirname(path))
    try:
        with os.fdopen(fd, mode, **({} if mode == "wb" else {"encoding": "utf-8"})) as f:
            f.write(data)
        os.chmod(tmp, 0o644)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def read_json(path, default):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def inside(path, root):
    path, root = os.path.realpath(path), os.path.realpath(root)
    return path == root or path.startswith(root + os.sep)


def pretty(name):
    """`02-sign_in.html` -> `Sign in`."""
    name = os.path.splitext(name)[0]
    name = re.sub(r"^\d+[-_. ]*", "", name) or name
    name = re.sub(r"[-_]+", " ", name).strip()
    return name[:1].upper() + name[1:] if name else "Untitled"


def slug(text):
    return re.sub(r"[^a-z0-9]+", "-", text.lower()).strip("-") or "x"


def now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


# ---------- the sadeem CLI ----------

def cli(args, timeout=10):
    try:
        p = subprocess.run([SADEEM] + args, capture_output=True, text=True, timeout=timeout)
        return p.returncode, p.stdout, p.stderr
    except (OSError, subprocess.TimeoutExpired) as e:
        return 1, "", str(e)


def pub(topic, data):
    text = json.dumps(data, separators=(",", ":"))
    for attempt in range(3):
        code, _, err = cli(["pub", topic, text])
        if code == 0:
            return True
        if code not in (4, 5):
            log("pub failed", topic, code, err.strip()[:200])
            return False
        time.sleep(1 + attempt)
    return False


def sub_loop():
    """Read the lines of `sadeem sub 'nigma.*'` into the queue. Start it again when it ends."""
    wait = 1
    while not stop.is_set():
        try:
            p = subprocess.Popen([SADEEM, "sub", "nigma.*"], stdout=subprocess.PIPE, text=True)
        except OSError as e:
            log("cannot start sadeem sub:", e)
            stop.wait(10)
            continue
        children.add(p)
        started = time.time()
        for line in p.stdout:
            try:
                events.put(json.loads(line))
            except ValueError:
                pass
        p.wait()
        children.discard(p)
        wait = 1 if time.time() - started > 30 else min(wait * 2, 30)
        stop.wait(wait)


def is_agent(session):
    """True for a session that the daemon started as one of the agent CLIs."""
    sid, cmd = session.get("id"), session.get("cmd")
    if not isinstance(sid, str) or not SESSION_ID.match(sid) or not isinstance(cmd, str) or not cmd.strip():
        return False
    return os.path.basename(cmd.split()[0]) in AGENTS


def sessions():
    code, out, _ = cli(["session", "ls", "--json"], timeout=5)
    if code != 0:
        return None
    try:
        data = json.loads(out)
        return data if isinstance(data, list) else None
    except ValueError:
        return None


# ---------- frames ----------

META_RE = re.compile(r"<meta\b[^>]*\bname\s*=\s*[\"']nigma[\"'][^>]*>", re.I)
CONTENT_RE = re.compile(r"\bcontent\s*=\s*[\"']([^\"']*)[\"']", re.I)
SIZE_RE = re.compile(r"(\d{1,5})\s*[x\u00d7]\s*(\d{1,5})")
AT_RE = re.compile(r"\bat\s*=\s*(-?\d{1,6})\s*,\s*(-?\d{1,6})")
TITLE_RE = re.compile(r"<title\b[^>]*>(.*?)</title>", re.I | re.S)
SVG_TAG_RE = re.compile(r"<svg\b[^>]*>", re.I)
IMG_RE = re.compile(r"(<(?:img|image)\b[^>]*?\b(?:src|href|xlink:href)\s*=\s*)([\"'])(.*?)\2", re.I | re.S)
URL_RE = re.compile(r"url\(\s*([\"']?)([^)\"']+)\1\s*\)", re.I)


def clamp_size(n):
    return max(16, min(int(n), 10000))


def frame_meta(text, is_svg):
    """Size, position and title that the file gives."""
    w = h = None
    at = None
    title = None
    m = TITLE_RE.search(text)
    if m:
        title = html.unescape(re.sub(r"\s+", " ", m.group(1)).strip())[:80] or None
    m = META_RE.search(text)
    if m:
        c = CONTENT_RE.search(m.group(0))
        if c:
            s = SIZE_RE.search(c.group(1))
            if s:
                w, h = int(s.group(1)), int(s.group(2))
            a = AT_RE.search(c.group(1))
            if a:
                at = (int(a.group(1)), int(a.group(2)))
    if is_svg:
        tag = SVG_TAG_RE.search(text)
        if tag:
            t = tag.group(0)
            a = re.search(r"data-nigma-at\s*=\s*[\"'](-?\d+)\s*,\s*(-?\d+)[\"']", t)
            if a:
                at = (int(a.group(1)), int(a.group(2)))
            if w is None:
                mw = re.search(r"\bwidth\s*=\s*[\"']([\d.]+)(?:px)?[\"']", t)
                mh = re.search(r"\bheight\s*=\s*[\"']([\d.]+)(?:px)?[\"']", t)
                vb = re.search(r"\bviewBox\s*=\s*[\"']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)", t)
                if mw and mh:
                    w, h = float(mw.group(1)), float(mh.group(1))
                elif vb:
                    w, h = float(vb.group(1)), float(vb.group(2))
    if w is None or h is None:
        w, h = (800, 600) if is_svg else (1440, 900)
    return clamp_size(w), clamp_size(h), at, title


def data_uri(ref, base_dir, root):
    """A local picture as a data URI, or None. The frame must hold all it needs."""
    ref = ref.strip()
    if not ref or ref.startswith(("data:", "#", "http:", "https:", "//", "blob:")):
        return None
    path = os.path.join(base_dir, ref.split("?")[0].split("#")[0])
    if not inside(path, root) or not os.path.isfile(path):
        return None
    try:
        if os.path.getsize(path) > MAX_ASSET_BYTES:
            return None
        with open(path, "rb") as f:
            raw = f.read()
    except OSError:
        return None
    kind = mimetypes.guess_type(path)[0] or "application/octet-stream"
    return "data:%s;base64,%s" % (kind, base64.b64encode(raw).decode("ascii"))


def inline_assets(text, base_dir, root):
    def img(m):
        uri = data_uri(html.unescape(m.group(3)), base_dir, root)
        return m.group(1) + m.group(2) + uri + m.group(2) if uri else m.group(0)

    def url(m):
        uri = data_uri(m.group(2), base_dir, root)
        return "url(%s)" % uri if uri else m.group(0)

    return URL_RE.sub(url, IMG_RE.sub(img, text))


class Doc:
    def __init__(self, root):
        self.root = root                      # the nigma folder
        self.project = os.path.dirname(root)
        self.id = hashlib.sha1(root.encode()).hexdigest()[:10]
        self.sig = None
        self.pages = []
        self.comments = []
        self.comments_error = None
        self.session = None
        self.mtime = 0

    @property
    def name(self):
        return "Sample" if self.root == SAMPLE else os.path.basename(self.project) or "Design"

    def signature(self):
        """Names, sizes and times of all files. A change means: build again."""
        sig = []
        newest = 0
        try:
            for base, dirs, files in os.walk(self.root):
                dirs[:] = sorted(d for d in dirs if not d.startswith((".", "_")) and d not in SKIP_DIRS)
                for name in sorted(files):
                    if name.startswith("."):
                        continue
                    try:
                        st = os.stat(os.path.join(base, name))
                    except OSError:
                        continue
                    sig.append((os.path.join(base, name), st.st_mtime_ns, st.st_size))
                    newest = max(newest, st.st_mtime)
                if len(sig) > 4000:
                    break
        except OSError:
            pass
        self.mtime = newest
        return sig

    def build(self):
        pages = []
        total = 0
        try:
            entries = sorted(os.scandir(self.root), key=lambda e: e.name)
        except OSError:
            entries = []
        groups = []
        loose = [e.name for e in entries if e.is_file() and e.name.lower().endswith(FRAME_EXT) and not e.name.startswith(".")]
        if loose:
            groups.append(("", "Main", self.root, loose))
        for e in entries:
            if e.is_dir() and not e.name.startswith((".", "_")) and e.name not in SKIP_DIRS:
                try:
                    names = sorted(n for n in os.listdir(e.path) if n.lower().endswith(FRAME_EXT) and not n.startswith("."))
                except OSError:
                    names = []
                if names:
                    groups.append((e.name, pretty(e.name), e.path, names))
        for page_id, page_name, folder, names in groups:
            frames = []
            for name in names:
                if total >= MAX_FRAMES:
                    break
                frame = self.build_frame(folder, name)
                if frame:
                    frames.append(frame)
                    total += 1
            layout(frames)
            pages.append({"id": page_id, "name": page_name, "frames": frames})
        self.pages = pages
        try:
            items = read_comments(self.root)[1]
            self.comments, self.comments_error = clean_comments(items or []), None
        except CommentsError as e:
            # Keep what the page had. The file stays for the user or the agent to repair.
            self.comments_error = str(e)

    def build_frame(self, folder, name):
        path = os.path.join(folder, name)
        try:
            if not inside(path, self.root) or os.path.getsize(path) > MAX_FRAME_BYTES:
                return None
            with open(path, encoding="utf-8", errors="replace") as f:
                text = f.read()
        except OSError:
            return None
        is_svg = name.lower().endswith(".svg")
        w, h, at, title = frame_meta(text, is_svg)
        text = inline_assets(text, folder, self.root)
        raw = text.encode("utf-8")
        digest = hashlib.sha1(raw).hexdigest()[:16]
        ext = "svg" if is_svg else "html"
        out = os.path.join(FRAMES, "%s.%s" % (digest, ext))
        if not os.path.exists(out):
            write_atomic(out, raw)
        return {"id": name, "name": title or pretty(name), "kind": ext, "w": w, "h": h,
                "at": at, "hash": digest, "src": "data/f/%s.%s" % (digest, ext)}

    def public(self):
        return {"id": self.id, "name": self.name, "path": self.root, "session": self.session,
                "sample": self.root == SAMPLE, "mtime": int(self.mtime),
                "pages": self.pages, "comments": self.comments, "comments_error": self.comments_error}

    def find(self, page_id, frame_id=None):
        for page in self.pages:
            if page["id"] == page_id:
                if frame_id is None:
                    return page, None
                for frame in page["frames"]:
                    if frame["id"] == frame_id:
                        return page, frame
                return page, None
        return None, None


def layout(frames):
    """Frames go left to right in the order of their names. `at=x,y` wins."""
    x = y = row_h = 0
    for f in frames:
        at = f.pop("at")
        if at:
            f["x"], f["y"] = at
            continue
        if x > 0 and x + f["w"] > ROW_WIDTH:
            x, y, row_h = 0, y + row_h + ROW_GAP, 0
        f["x"], f["y"] = x, y
        x += f["w"] + GAP
        row_h = max(row_h, f["h"])


# ---------- comments ----------

class CommentsError(Exception):
    pass


def read_comments(root):
    """The parsed file as (data, list). No file: an empty list. A file that is not correct: CommentsError."""
    path = os.path.join(root, "comments.json")
    if not os.path.exists(path):
        return {"comments": []}, None
    try:
        with open(path, encoding="utf-8") as f:
            raw = json.load(f)
    except (OSError, ValueError) as e:
        raise CommentsError("comments.json is not correct JSON") from e
    items = raw.get("comments") if isinstance(raw, dict) else raw
    if not isinstance(items, list):
        raise CommentsError("comments.json has no list of comments")
    return (raw if isinstance(raw, dict) else {"comments": items}), items


def clean_comments(items):
    """The comments as the page gets them. This never goes back to the file."""
    out = []
    for c in items:
        if not isinstance(c, dict) or not c.get("id"):
            continue
        msgs = []
        for m in c.get("messages") if isinstance(c.get("messages"), list) else []:
            if isinstance(m, dict) and isinstance(m.get("text"), str):
                msgs.append({"from": "agent" if m.get("from") == "agent" else "user",
                             "text": m["text"][:4000], "at": str(m.get("at") or "")[:40]})
        if not msgs:
            continue
        try:
            x, y = float(c.get("x") or 0), float(c.get("y") or 0)
        except (TypeError, ValueError):
            x = y = 0
        out.append({"id": str(c["id"])[:40], "page": str(c.get("page") or ""),
                    "frame": str(c["frame"]) if c.get("frame") else None,
                    "x": round(x), "y": round(y), "resolved": bool(c.get("resolved")), "messages": msgs})
    return out


def on_comment(doc, d):
    """Change comments.json. It works on the file as it is, so nothing that an agent wrote is lost.
    A file that does not parse stays as it is: CommentsError."""
    op = d.get("op")
    cid = str(d.get("id") or "")[:40]
    text = d.get("text")
    text = text.strip()[:4000] if isinstance(text, str) else ""
    raw, items = read_comments(doc.root)
    if items is None:
        items = raw["comments"]
    found = next((c for c in items if isinstance(c, dict) and str(c.get("id")) == cid), None)
    msg = {"from": "user", "text": text, "at": now_iso()}
    if op == "add" and cid and text and not found:
        try:
            x, y = round(float(d.get("x") or 0)), round(float(d.get("y") or 0))
        except (TypeError, ValueError):
            x = y = 0
        items.append({"id": cid, "page": str(d.get("page") or ""),
                      "frame": str(d["frame"]) if d.get("frame") else None,
                      "x": x, "y": y, "resolved": False, "messages": [msg]})
    elif op == "reply" and found and text:
        if not isinstance(found.get("messages"), list):
            found["messages"] = []
        found["messages"].append(msg)
        found["resolved"] = False
    elif op in ("resolve", "reopen") and found:
        found["resolved"] = op == "resolve"
    elif op == "delete" and found:
        items.remove(found)
    else:
        return False
    write_atomic(os.path.join(doc.root, "comments.json"), json.dumps(raw, indent=2, ensure_ascii=False) + "\n")
    return True


# ---------- exports ----------

def find_chrome():
    """A browser that is already on the machine, for PNG and PDF. The real binary first, not a wrapper on PATH."""
    paths = ["/opt/google/chrome/chrome", "/usr/bin/google-chrome-stable", "/usr/bin/google-chrome",
             "/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium", "/usr/bin/microsoft-edge",
             "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
             "/Applications/Chromium.app/Contents/MacOS/Chromium"]
    for path in paths:
        if os.path.isfile(path) and os.access(path, os.X_OK):
            return path
    for name in ("google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "microsoft-edge"):
        path = shutil.which(name)
        if path:
            return path
    return None


CHROME = find_chrome()
FORMATS = ["html", "svg"] + (["png", "pdf"] if CHROME else [])
FRAME_CSP = ("default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:")


def frame_source(frame):
    with open(os.path.join(PLUGIN_DIR, frame["src"]), encoding="utf-8") as f:
        return f.read()


def frame_iframe(frame, x, y):
    """A frame of an export. `sandbox` stops its scripts, also in a headless browser."""
    text = frame_source(frame)
    if frame["kind"] == "svg":
        text = ("<!doctype html><style>html,body{margin:0;height:100%%;overflow:hidden}"
                "svg{display:block;width:100%%;height:100%%}</style>%s" % text)
    return ('<iframe sandbox csp="%s" scrolling="no" style="left:%dpx;top:%dpx;width:%dpx;height:%dpx" srcdoc="%s"></iframe>'
            % (FRAME_CSP, x, y, frame["w"], frame["h"], html.escape(text, quote=True)))


def board_html(title, frames, pad, titles):
    """One HTML file that shows the frames at their places."""
    if not frames:
        raise ValueError("no frames")
    x0 = min(f["x"] for f in frames)
    y0 = min(f["y"] for f in frames)
    w = max(f["x"] + f["w"] for f in frames) - x0 + 2 * pad
    h = max(f["y"] + f["h"] for f in frames) - y0 + 2 * pad
    parts = []
    for f in frames:
        x, y = f["x"] - x0 + pad, f["y"] - y0 + pad
        if titles:
            parts.append('<div class="t" style="left:%dpx;top:%dpx">%s</div>' % (x, y - 30, html.escape(f["name"])))
        parts.append(frame_iframe(f, x, y))
    page = ("<!doctype html><html><head><meta charset=\"utf-8\"><title>%s</title><style>"
            "@page{size:%dpx %dpx;margin:0}html,body{margin:0}"
            "body{position:relative;width:%dpx;height:%dpx;background:%s;overflow:hidden;"
            "-webkit-print-color-adjust:exact;print-color-adjust:exact}"
            "iframe{position:absolute;border:0;background:#fff}"
            ".t{position:absolute;font:500 20px/1 Inter,system-ui,sans-serif;color:#6b7280;white-space:nowrap}"
            "</style></head><body>%s</body></html>"
            % (html.escape(title), w, h, w, h, "#f1f0ec" if titles else "#fff", "".join(parts)))
    return page, w, h


def run_chrome(args, out, timeout=45):
    """Run the browser until `out` is complete. Then end it: some builds stay open after the file is written."""
    os.makedirs(EXPORTS, exist_ok=True)
    profile = tempfile.mkdtemp(prefix=".chrome-", dir=EXPORTS)
    cmd = [CHROME, "--headless=new", "--disable-gpu", "--hide-scrollbars", "--no-first-run",
           "--disable-extensions", "--user-data-dir=" + profile]
    if hasattr(os, "geteuid") and os.geteuid() == 0:
        cmd.append("--no-sandbox")
    if os.path.exists(out):
        os.unlink(out)
    p = subprocess.Popen(cmd + args, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    children.add(p)
    try:
        end, size, same = time.time() + timeout, -1, 0
        while p.poll() is None and time.time() < end and same < 4:
            time.sleep(0.25)
            now = os.path.getsize(out) if os.path.exists(out) else -1
            same = same + 1 if now > 0 and now == size else 0
            size = now
    finally:
        if p.poll() is None:
            try:
                os.killpg(p.pid, signal.SIGKILL)
            except OSError:
                pass
            p.wait()
        children.discard(p)
        shutil.rmtree(profile, ignore_errors=True)
    if not os.path.exists(out) or os.path.getsize(out) == 0:
        raise RuntimeError("the browser made no file")


def do_export(doc, d):
    fmt = d.get("format")
    if fmt not in FORMATS:
        raise ValueError("format not available")
    page, frame = doc.find(str(d.get("page") or ""), d.get("frame") or None)
    if not page or (d.get("frame") and not frame):
        raise ValueError("not found")
    base = "-".join([slug(doc.name), slug(page["name"])] + ([slug(frame["name"])] if frame else []))
    out_dir = os.path.join(doc.root, "exports")
    os.makedirs(out_dir, exist_ok=True)
    out = os.path.join(out_dir, "%s.%s" % (base, fmt))
    if fmt == "svg":
        if not frame or frame["kind"] != "svg":
            raise ValueError("only an SVG frame has an SVG export")
        shutil.copyfile(os.path.join(PLUGIN_DIR, frame["src"]), out)
    elif fmt == "html" and frame and frame["kind"] == "html":
        shutil.copyfile(os.path.join(PLUGIN_DIR, frame["src"]), out)
    else:
        frames = [frame] if frame else page["frames"]
        text, w, h = board_html("%s - %s" % (doc.name, page["name"]), frames, 0 if frame else 80, not frame)
        if fmt == "html":
            write_atomic(out, text)
        else:
            os.makedirs(EXPORTS, exist_ok=True)
            fd, tmp = tempfile.mkstemp(suffix=".html", prefix=".tmp-", dir=EXPORTS)
            with os.fdopen(fd, "w", encoding="utf-8") as f:
                f.write(text)
            try:
                if fmt == "png":
                    scale = 2 if max(w, h) <= 4000 else 1
                    run_chrome(["--force-device-scale-factor=%d" % scale, "--window-size=%d,%d" % (w, h),
                                "--screenshot=" + out, "file://" + tmp], out)
                else:
                    run_chrome(["--no-pdf-header-footer", "--print-to-pdf=" + out, "file://" + tmp], out)
            finally:
                os.unlink(tmp)
    os.makedirs(EXPORTS, exist_ok=True)
    name = os.path.basename(out)
    tmp = os.path.join(EXPORTS, ".tmp-" + name)
    shutil.copyfile(out, tmp)
    os.replace(tmp, os.path.join(EXPORTS, name))
    return {"url": "data/exports/" + name, "path": out, "name": name}


# ---------- the worker ----------

class Worker:
    def __init__(self):
        self.docs = {}                 # root -> Doc
        self.roots = read_json(os.path.join(DATA, "roots.json"), {})
        if not isinstance(self.roots, dict):
            self.roots = {}
        self.sessions = []
        self.focus = read_json(os.path.join(DATA, "index.json"), {}).get("focus")
        self.rev = 0
        self.dirty = True

    def by_id(self, doc_id):
        return next((d for d in self.docs.values() if d.id == doc_id), None)

    def add_root(self, root, session=None):
        root = os.path.realpath(root)
        if not os.path.isdir(root):
            return None
        entry = self.roots.get(root)
        if not isinstance(entry, dict):
            entry = self.roots[root] = {}
            self.save_roots()
        if session and entry.get("session") != session:
            entry["session"] = session
            self.save_roots()
        return root

    def save_roots(self):
        write_atomic(os.path.join(DATA, "roots.json"), json.dumps(self.roots, indent=1))

    def refresh_sessions(self):
        found = sessions()
        if found is None:
            return
        self.sessions = found
        for s in found:
            for key in ("cwd", "repo_root"):
                folder = s.get(key)
                if isinstance(folder, str) and folder and os.path.isdir(os.path.join(folder, "nigma")):
                    self.add_root(os.path.join(folder, "nigma"))

    def session_of(self, doc):
        """The live agent session that works on this document, or None. Never a shell or another program."""
        live = {}
        for item in self.sessions:
            if isinstance(item, dict) and is_agent(item):
                live[item["id"]] = item
        said = (self.roots.get(doc.root) or {}).get("session")
        if said in live:
            return said
        for sid, item in live.items():
            folders = [item.get("cwd"), item.get("repo_root")]
            if any(isinstance(f, str) and f and inside(f, doc.project) for f in folders):
                return sid
        return None

    def scan(self):
        roots = [SAMPLE] + [r for r in self.roots if r != SAMPLE]
        for root in roots[:MAX_DOCS]:
            if not os.path.isdir(root):
                if root in self.docs:
                    del self.docs[root]
                    self.dirty = True
                if root in self.roots and not os.path.isdir(os.path.dirname(root)):
                    del self.roots[root]
                    self.save_roots()
                continue
            doc = self.docs.get(root)
            if not doc:
                doc = self.docs[root] = Doc(root)
            sig = doc.signature()
            if sig != doc.sig:
                doc.sig = sig
                doc.build()
                self.dirty = True
            session = self.session_of(doc)
            if session != doc.session:
                doc.session = session
                self.dirty = True

    def write(self, extra=None):
        self.rev = max(self.rev + 1, int(time.time() * 1000))
        docs = [d.public() for d in self.docs.values() if d.pages]
        docs.sort(key=lambda d: (d["sample"], -d["mtime"]))
        index = {"rev": self.rev, "instance": INSTANCE, "formats": FORMATS, "focus": self.focus, "docs": docs}
        write_atomic(os.path.join(DATA, "index.json"), json.dumps(index, separators=(",", ":")))
        self.dirty = False
        self.sweep(docs)
        data = {"rev": self.rev}
        data.update(extra or {})
        pub("nigma.changed", data)

    def sweep(self, docs):
        """Remove frame files that no document uses."""
        used = {os.path.basename(f["src"]) for d in docs for p in d["pages"] for f in p["frames"]}
        try:
            for name in os.listdir(FRAMES):
                path = os.path.join(FRAMES, name)
                if name not in used and time.time() - os.path.getmtime(path) > 60:
                    os.unlink(path)
        except OSError:
            pass

    def handle(self, ev):
        topic = ev.get("topic")
        d = ev.get("data") if isinstance(ev.get("data"), dict) else {}
        # Events come from all machines of the account. Only a program or a page of this machine gives orders.
        if ev.get("machine") != MACHINE:
            return
        # A page names its worker. `nigma.open` comes from an agent, which does not know the value.
        if d.get("to") != INSTANCE and (topic in ("nigma.comment", "nigma.export", "nigma.tell") or d.get("to") is not None):
            return
        if topic == "nigma.hello":
            self.dirty = True
        elif topic == "nigma.open":
            self.on_open(d, ev.get("session"))
        elif topic == "nigma.comment":
            doc = self.by_id(d.get("doc"))
            if not doc:
                raise ValueError("no such document")
            if on_comment(doc, d):
                doc.sig = None
        elif topic == "nigma.export":
            # A browser export can take seconds: one thread does them in order, so the scan goes on,
            # only one browser runs, and two exports never write the same file at the same time.
            try:
                exports.put_nowait(d)
            except queue.Full:
                pub("nigma.exported", {"id": d.get("id"), "ok": False, "error": "too many exports, try again"})
        elif topic == "nigma.tell":
            self.on_tell(d)

    def export_loop(self):
        while not stop.is_set():
            try:
                d = exports.get(timeout=1)
            except queue.Empty:
                continue
            try:
                self.on_export(d)
            except Exception as e:  # one bad export never ends the thread
                log("export error:", repr(e))
                pub("nigma.exported", {"id": d.get("id"), "ok": False, "error": "export failed"})

    def on_export(self, d):
        doc = self.by_id(d.get("doc"))
        reply = {"id": d.get("id"), "ok": False}
        try:
            if not doc:
                raise ValueError("not found")
            reply.update(do_export(doc, d))
            reply["ok"] = True
        except (ValueError, RuntimeError, OSError) as e:
            reply["error"] = str(e)[:200]
            log("export failed:", e)
        pub("nigma.exported", reply)

    def on_open(self, d, session):
        """An agent says: look here. `path` is a file or folder in or above `nigma/`."""
        path = d.get("path")
        if not isinstance(path, str) or not os.path.isabs(path):
            return
        path = os.path.realpath(path)
        root = None
        probe = path
        for _ in range(4):
            if os.path.basename(probe) == "nigma" and os.path.isdir(probe):
                root = probe
                break
            probe = os.path.dirname(probe)
        if not root and os.path.isdir(os.path.join(path, "nigma")):
            root = os.path.join(path, "nigma")
        if not root or not self.add_root(root, session if isinstance(session, str) else None):
            return
        self.scan()
        doc = self.docs.get(root)
        if not doc:
            return
        rel = os.path.relpath(path, root).split(os.sep) if path != root and inside(path, root) else []
        page = frame = None
        if rel and rel[0].lower().endswith(FRAME_EXT):
            page, frame = "", rel[0]
        elif rel:
            page = rel[0]
            frame = rel[1] if len(rel) > 1 else None
        self.focus = {"doc": doc.id, "page": page, "frame": frame, "at": now_iso()}
        self.write({"focus": self.focus})

    def on_tell(self, d):
        doc = self.by_id(d.get("doc"))
        reply = {"doc": d.get("doc"), "ok": False}
        self.refresh_sessions()
        session = self.session_of(doc) if doc else None
        if session:
            n = sum(1 for c in doc.comments if not c["resolved"])
            # Fixed words and a number only: no path and no name from the disk goes into a terminal.
            text = ("Nigma: the user left %d open comment%s on the design. Read nigma/comments.json in the project, "
                    "change the frames, and add a reply to each comment that you handled." % (n, "" if n == 1 else "s"))
            code, _, err = cli(["session", "prompt", session, text], timeout=15)
            reply["ok"] = code == 0
            if code != 0:
                reply["error"] = err.strip()[:200]
        else:
            reply["error"] = "no session"
        pub("nigma.told", reply)

    def safe_handle(self, ev):
        try:
            self.handle(ev)
        except Exception as e:  # report it to the page and go on
            d = ev.get("data") if isinstance(ev, dict) and isinstance(ev.get("data"), dict) else {}
            text = str(e) if isinstance(e, (CommentsError, ValueError)) else "the worker could not do this"
            log("event failed:", ev.get("topic") if isinstance(ev, dict) else "?", repr(e))
            pub("nigma.failed", {"topic": ev.get("topic") if isinstance(ev, dict) else None,
                                 "doc": d.get("doc"), "id": d.get("id"), "error": text[:200]})

    def run(self):
        os.makedirs(FRAMES, exist_ok=True)
        threading.Thread(target=sub_loop, daemon=True).start()
        threading.Thread(target=self.export_loop, daemon=True).start()
        last_sessions = 0
        log("started, formats:", ",".join(FORMATS))
        while not stop.is_set():
            try:
                if time.time() - last_sessions > SESSIONS_EVERY:
                    self.refresh_sessions()
                    last_sessions = time.time()
                try:
                    self.safe_handle(events.get(timeout=POLL))
                    while True:
                        self.safe_handle(events.get_nowait())
                except queue.Empty:
                    pass
                self.scan()
                if self.dirty:
                    self.write()
            except Exception as e:  # a full disk or a folder that went away: wait and try again
                log("scan failed:", repr(e))
                stop.wait(2)


def end(*_):
    stop.set()
    for p in list(children):
        try:
            p.terminate()
        except OSError:
            pass


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, end)
    signal.signal(signal.SIGINT, end)
    try:
        Worker().run()
    finally:
        end()
    sys.exit(0)
