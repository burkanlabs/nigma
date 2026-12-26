import { existsSync } from "node:fs";
import { DEFAULT_BROWSER_WS, DEFAULT_CDP_URL, LIMITS } from "./config.ts";
import { FRAME_CSP } from "./compiler.ts";

export interface BrowserStatus {
  available: boolean;
  mode: "cdp" | "playwright-ws" | "local-chrome" | "none";
  endpoint?: string;
  error?: string;
}

export interface CaptureResult {
  html: string;
  png: Buffer;
  w: number;
  h: number;
  title: string;
}

const LOCAL_CHROME_CANDIDATES = [
  process.env.NIGMA_CHROME_PATH || "",
  // Linux
  "/usr/local/bin/google-chrome",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/snap/bin/chromium",
  // macOS
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
].filter(Boolean);

let cachedPlaywright: typeof import("playwright-core") | null = null;

async function getPlaywright(): Promise<typeof import("playwright-core")> {
  if (cachedPlaywright) return cachedPlaywright;
  cachedPlaywright = await import("playwright-core");
  return cachedPlaywright;
}

export function findLocalChrome(): string | null {
  for (const p of LOCAL_CHROME_CANDIDATES) {
    if (existsSync(p)) return p;
  }
  return null;
}

async function openBrowser(): Promise<{
  browser: import("playwright-core").Browser;
  mode: "cdp" | "playwright-ws" | "local-chrome";
  endpoint: string;
}> {
  const pw = await getPlaywright();

  // 1. Explicit CDP endpoint
  if (DEFAULT_CDP_URL) {
    const browser = await pw.chromium.connectOverCDP(DEFAULT_CDP_URL, { timeout: 5000 });
    return { browser, mode: "cdp", endpoint: DEFAULT_CDP_URL };
  }

  // 2. Explicit Playwright WS server
  if (DEFAULT_BROWSER_WS) {
    try {
      const browser = await pw.chromium.connect(DEFAULT_BROWSER_WS, { timeout: 4000 });
      return { browser, mode: "playwright-ws", endpoint: DEFAULT_BROWSER_WS };
    } catch {
      // Fall through automatically to local browser
    }
  }

  // 3. Zero-config local Chrome / Chromium / Playwright Chromium
  const localPath = findLocalChrome() || (existsSync(pw.chromium.executablePath()) ? pw.chromium.executablePath() : null);
  if (!localPath) {
    throw new Error(
      "No Chrome or Chromium found. Install Chrome/Chromium or set NIGMA_CDP_URL."
    );
  }

  const args = ["--disable-gpu", "--disable-dev-shm-usage", "--hide-scrollbars"];
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    args.push("--no-sandbox");
  }

  const browser = await pw.chromium.launch({
    executablePath: localPath,
    headless: true,
    args,
    timeout: 15000,
  });
  return { browser, mode: "local-chrome", endpoint: localPath };
}

export async function checkBrowser(): Promise<BrowserStatus> {
  if (DEFAULT_CDP_URL) {
    try {
      const pw = await getPlaywright();
      const b = await pw.chromium.connectOverCDP(DEFAULT_CDP_URL, { timeout: 2500 });
      await b.close();
      return { available: true, mode: "cdp", endpoint: DEFAULT_CDP_URL };
    } catch (err) {
      // fall through to local
      const local = findLocalChrome();
      if (local) return { available: true, mode: "local-chrome", endpoint: local };
      return {
        available: false,
        mode: "none",
        endpoint: DEFAULT_CDP_URL,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  if (DEFAULT_BROWSER_WS) {
    try {
      const pw = await getPlaywright();
      const b = await pw.chromium.connect(DEFAULT_BROWSER_WS, { timeout: 2500 });
      await b.close();
      return { available: true, mode: "playwright-ws", endpoint: DEFAULT_BROWSER_WS };
    } catch {
      // fall through to local
    }
  }

  const local = findLocalChrome();
  if (local) {
    return { available: true, mode: "local-chrome", endpoint: local };
  }

  try {
    const pw = await getPlaywright();
    const pwPath = pw.chromium.executablePath();
    if (pwPath && existsSync(pwPath)) {
      return { available: true, mode: "local-chrome", endpoint: pwPath };
    }
  } catch {
    // ignore
  }

  return {
    available: false,
    mode: "none",
    error: "No Chrome or Chromium found on this machine.",
  };
}

export async function renderHtmlToPng(
  html: string,
  w: number,
  h: number,
  scale = 2
): Promise<Buffer> {
  const { browser } = await openBrowser();
  try {
    const context = await browser.newContext({
      viewport: { width: Math.round(w), height: Math.round(h) },
      deviceScaleFactor: scale,
      javaScriptEnabled: false,
    });
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: "load", timeout: 15000 });
    await page.evaluate(() => document.fonts?.ready).catch(() => {});
    const buf = await page.screenshot({
      type: "png",
      clip: { x: 0, y: 0, width: Math.round(w), height: Math.round(h) },
    });
    await context.close();
    return Buffer.from(buf);
  } finally {
    await browser.close();
  }
}

export async function renderHtmlToPdf(
  html: string,
  w: number,
  h: number
): Promise<Buffer> {
  const { browser } = await openBrowser();
  try {
    const context = await browser.newContext({
      viewport: { width: Math.round(w), height: Math.round(h) },
      javaScriptEnabled: false,
    });
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: "load", timeout: 15000 });
    await page.evaluate(() => document.fonts?.ready).catch(() => {});
    const buf = await page.pdf({
      width: `${Math.round(w)}px`,
      height: `${Math.round(h)}px`,
      printBackground: true,
      margin: { top: "0px", right: "0px", bottom: "0px", left: "0px" },
    });
    await context.close();
    return Buffer.from(buf);
  } finally {
    await browser.close();
  }
}

export async function renderPageToBoardPdf(
  frames: Array<{ title: string; html: string; w: number; h: number }>
): Promise<Buffer> {
  if (frames.length === 1) {
    const f = frames[0]!;
    return renderHtmlToPdf(f.html, f.w, f.h);
  }
  const { browser } = await openBrowser();
  try {
    const maxW = Math.max(...frames.map((f) => f.w), 800);
    const maxH = Math.max(...frames.map((f) => f.h), 600);
    const sections = frames
      .map(
        (f) =>
          `<section class="pg" style="width:${f.w}px;height:${f.h}px"><iframe sandbox="" srcdoc="${f.html
            .replace(/&/g, "&amp;")
            .replace(/"/g, "&quot;")}" style="width:${f.w}px;height:${f.h}px;border:0;display:block"></iframe></section>`
      )
      .join("\n");
    const doc = `<!doctype html><html><head><meta charset="utf-8"><style>@page{margin:0}html,body{margin:0;padding:0;background:#fff}.pg{page-break-after:always;break-after:page;overflow:hidden}.pg:last-child{page-break-after:auto}</style></head><body>${sections}</body></html>`;
    const context = await browser.newContext({
      viewport: { width: Math.round(maxW), height: Math.round(maxH) },
      javaScriptEnabled: false,
    });
    const page = await context.newPage();
    await page.setContent(doc, { waitUntil: "load", timeout: 25000 });
    const buf = await page.pdf({
      width: `${Math.round(maxW)}px`,
      height: `${Math.round(maxH)}px`,
      printBackground: true,
      margin: { top: "0px", right: "0px", bottom: "0px", left: "0px" },
    });
    await context.close();
    return Buffer.from(buf);
  } finally {
    await browser.close();
  }
}

export async function captureUrlToStaticFrame(
  url: string,
  opts: {
    w?: number;
    h?: number;
    waitSelector?: string;
    dark?: boolean;
    fullPage?: boolean;
  } = {}
): Promise<CaptureResult> {
  const width = Math.max(LIMITS.MIN_FRAME_DIM, Math.min(LIMITS.MAX_FRAME_DIM, opts.w || 1440));
  const height = Math.max(LIMITS.MIN_FRAME_DIM, Math.min(LIMITS.MAX_FRAME_DIM, opts.h || 900));

  const { browser } = await openBrowser();
  try {
    const context = await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: 2,
      colorScheme: opts.dark ? "dark" : "light",
    });
    const page = await context.newPage();
    await page.goto(url, { waitUntil: "load", timeout: 30000 });
    if (opts.waitSelector) {
      await page.waitForSelector(opts.waitSelector, { timeout: 15000 });
    }
    await page.evaluate(() => document.fonts?.ready).catch(() => {});

    const finalHeight = opts.fullPage
      ? Math.min(
          LIMITS.MAX_FRAME_DIM,
          Math.max(
            height,
            await page.evaluate(() => document.documentElement.scrollHeight)
          )
        )
      : height;

    if (finalHeight !== height) {
      await page.setViewportSize({ width, height: finalHeight });
    }

    const frozen = await page.evaluate(async (maxAssetBytes: number) => {
      async function fetchAsDataUri(href: string): Promise<string | null> {
        try {
          const resp = await fetch(href);
          if (!resp.ok) return null;
          const blob = await resp.blob();
          if (blob.size > maxAssetBytes) return null;
          return await new Promise<string>((resolve) => {
            const reader = new FileReader();
            reader.onloadend = () => resolve(String(reader.result || ""));
            reader.onerror = () => resolve("");
            reader.readAsDataURL(blob);
          });
        } catch {
          return null;
        }
      }

      const cssParts: string[] = [];
      for (const sheet of Array.from(document.styleSheets)) {
        try {
          const rules = Array.from(sheet.cssRules || []);
          let text = rules.map((r) => r.cssText).join("\n");
          const baseHref = sheet.href || location.href;
          const urls = new Set<string>();
          text.replace(/url\(\s*["']?([^"')]+)["']?\s*\)/g, (_m, u: string) => {
            if (u && !u.startsWith("data:") && !u.startsWith("#")) urls.add(u);
            return _m;
          });
          for (const u of urls) {
            const abs = new URL(u, baseHref).href;
            const dataUri = await fetchAsDataUri(abs);
            if (dataUri) text = text.split(u).join(dataUri);
          }
          cssParts.push(text);
        } catch {
          // Cross-origin stylesheet without CORS
        }
      }

      const clone = document.documentElement.cloneNode(true) as HTMLElement;

      const origInputs = document.querySelectorAll("input, textarea, select");
      const cloneInputs = clone.querySelectorAll("input, textarea, select");
      origInputs.forEach((el, idx) => {
        const c = cloneInputs[idx];
        if (!c) return;
        if (el instanceof HTMLInputElement) {
          c.setAttribute("value", el.value);
          if (el.checked) c.setAttribute("checked", "");
          else c.removeAttribute("checked");
        } else if (el instanceof HTMLTextAreaElement) {
          c.textContent = el.value;
        } else if (el instanceof HTMLSelectElement) {
          const opts = c.querySelectorAll("option");
          opts.forEach((o, oi) => {
            if (oi === el.selectedIndex) o.setAttribute("selected", "");
            else o.removeAttribute("selected");
          });
        }
      });

      const origCanvases = document.querySelectorAll("canvas");
      const cloneCanvases = clone.querySelectorAll("canvas");
      origCanvases.forEach((cv, idx) => {
        const c = cloneCanvases[idx];
        if (!c) return;
        try {
          const img = document.createElement("img");
          img.src = cv.toDataURL("image/png");
          img.className = cv.className;
          img.setAttribute("style", cv.getAttribute("style") || "");
          img.width = cv.width;
          img.height = cv.height;
          c.replaceWith(img);
        } catch {
          // tainted canvas
        }
      });

      const imgs = Array.from(clone.querySelectorAll("img"));
      for (const img of imgs) {
        const src = img.getAttribute("src");
        if (!src || src.startsWith("data:")) continue;
        const abs = new URL(src, location.href).href;
        const dataUri = await fetchAsDataUri(abs);
        if (dataUri) {
          img.setAttribute("src", dataUri);
          img.removeAttribute("srcset");
        }
      }

      clone
        .querySelectorAll("script, link[rel='stylesheet'], link[rel='modulepreload'], link[rel='preload'], iframe, object, embed, noscript")
        .forEach((n) => n.remove());
      clone.querySelectorAll("*").forEach((el) => {
        for (const attr of Array.from(el.attributes)) {
          if (attr.name.toLowerCase().startsWith("on")) {
            el.removeAttribute(attr.name);
          }
        }
      });

      const head = clone.querySelector("head") || document.createElement("head");
      if (!clone.querySelector("head")) clone.prepend(head);
      const styleEl = document.createElement("style");
      styleEl.textContent = cssParts.join("\n");
      head.appendChild(styleEl);

      return {
        title: document.title || "",
        html: "<!doctype html>\n" + clone.outerHTML,
      };
    }, LIMITS.MAX_ASSET_BYTES);

    const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}">`;
    const finalHtml = frozen.html.replace(/<head\b[^>]*>/i, (m) => `${m}\n${cspMeta}`);

    const png = Buffer.from(
      await page.screenshot({
        type: "png",
        clip: { x: 0, y: 0, width, height: finalHeight },
      })
    );

    await context.close();
    return {
      html: finalHtml,
      png,
      w: width,
      h: finalHeight,
      title: frozen.title || new URL(url).pathname.replace(/^\//, "") || "Captured",
    };
  } finally {
    await browser.close();
  }
}

export async function hitTestElement(
  html: string,
  w: number,
  h: number,
  x: number,
  y: number
): Promise<{ selector: string; tag: string; text: string } | null> {
  try {
    const { browser } = await openBrowser();
    try {
      const context = await browser.newContext({
        viewport: { width: Math.round(w), height: Math.round(h) },
        javaScriptEnabled: false,
      });
      const page = await context.newPage();
      await page.setContent(html, { waitUntil: "load", timeout: 10000 });
      const info = await page.evaluate(
        ({ px, py }: { px: number; py: number }) => {
          const el = document.elementFromPoint(px, py);
          if (!el) return null;
          const tag = el.tagName.toLowerCase();
          const id = el.id ? `#${el.id}` : "";
          const cls =
            typeof el.className === "string" && el.className.trim()
              ? "." + el.className.trim().split(/\s+/).slice(0, 2).join(".")
              : "";
          const text = (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 80);
          return { selector: `${tag}${id}${cls}`, tag, text };
        },
        { px: x, py: y }
      );
      await context.close();
      return info;
    } finally {
      await browser.close();
    }
  } catch {
    return null;
  }
}
