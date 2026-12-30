import { createHash } from "node:crypto";
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
} from "node:fs";
import { basename, extname, join, resolve } from "node:path";
import { LIMITS } from "./config.ts";
import {
  cleanDisplayName,
  type DiscoveredFrame,
  type DiscoveredProject,
} from "./library.ts";
import type { CompiledFrameMeta } from "./types.ts";

export const FRAME_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";

const MIME_MAP: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};

const FONT_FORMAT: Record<string, string> = {
  ".woff2": "woff2",
  ".woff": "woff",
  ".ttf": "truetype",
  ".otf": "opentype",
};

export interface CompileResult {
  meta: CompiledFrameMeta;
  html: string;
}

export interface ProjectBuildContext {
  tokensCss: string;
  fontsCss: string;
  components: Map<string, string>;
  projectDir: string;
  assetsDir: string | null;
  warnings: string[];
}

function clampDim(n: number, fallback: number): number {
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(LIMITS.MIN_FRAME_DIM, Math.min(LIMITS.MAX_FRAME_DIM, Math.round(n)));
}

function parseSvgNumber(val: string | undefined): number {
  if (!val) return 0;
  const cleaned = val.trim().replace(/px$/i, "");
  const n = Number(cleaned);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function readImageDimensions(buf: Buffer, ext: string): { w: number; h: number } {
  // PNG: bytes 16..24 are big-endian width, height
  if (ext === ".png" && buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50) {
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
  }
  // GIF: bytes 6..10 are little-endian width, height
  if (ext === ".gif" && buf.length >= 10 && buf.subarray(0, 3).toString("ascii") === "GIF") {
    return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) };
  }
  // JPEG: scan SOF0/SOF2 markers
  if ((ext === ".jpg" || ext === ".jpeg") && buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 8 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1]!;
      const len = buf.readUInt16BE(i + 2);
      if (marker === 0xc0 || marker === 0xc2) {
        return { h: buf.readUInt16BE(i + 5), w: buf.readUInt16BE(i + 7) };
      }
      i += 2 + len;
    }
  }
  // WebP: VP8 / VP8L / VP8X
  if (ext === ".webp" && buf.length >= 30 && buf.subarray(0, 4).toString("ascii") === "RIFF") {
    const chunk = buf.subarray(12, 16).toString("ascii");
    if (chunk === "VP8X") {
      const w = 1 + (buf[24]! | (buf[25]! << 8) | (buf[26]! << 16));
      const h = 1 + (buf[27]! | (buf[28]! << 8) | (buf[29]! << 16));
      return { w, h };
    }
  }
  return { w: 1200, h: 800 };
}

export function buildProjectContext(project: DiscoveredProject): ProjectBuildContext {
  const warnings: string[] = [];
  let tokensCss = "";
  if (project.tokensPath && existsSync(project.tokensPath)) {
    try {
      tokensCss = readFileSync(project.tokensPath, "utf8");
    } catch (err) {
      warnings.push(`Could not read tokens.css: ${String(err)}`);
    }
  }

  // Generate @font-face declarations for local project fonts
  const fontRules: string[] = [];
  if (project.fontsDir && existsSync(project.fontsDir)) {
    for (const f of readdirSync(project.fontsDir).sort()) {
      const ext = extname(f).toLowerCase();
      const format = FONT_FORMAT[ext];
      const mime = MIME_MAP[ext];
      if (!format || !mime) continue;
      const full = join(project.fontsDir, f);
      try {
        const st = statSync(full);
        if (!st.isFile()) continue;
        if (st.size > LIMITS.MAX_ASSET_BYTES) {
          warnings.push(`Font ${f} exceeds ${LIMITS.MAX_ASSET_BYTES} bytes, skipped.`);
          continue;
        }
        const b64 = readFileSync(full).toString("base64");
        // Parse optional weight/style from name like Inter-Bold.woff2 or Inter-600.woff2
        const stem = basename(f, ext);
        const parts = stem.split(/[-_]/);
        const family = parts[0] || stem;
        let weight = "400";
        let style = "normal";
        const rest = parts.slice(1).join(" ").toLowerCase();
        if (rest.includes("italic")) style = "italic";
        if (rest.includes("thin") || rest.includes("100")) weight = "100";
        else if (rest.includes("extralight") || rest.includes("200")) weight = "200";
        else if (rest.includes("light") || rest.includes("300")) weight = "300";
        else if (rest.includes("medium") || rest.includes("500")) weight = "500";
        else if (rest.includes("semibold") || rest.includes("600")) weight = "600";
        else if (rest.includes("bold") || rest.includes("700")) weight = "700";
        else if (rest.includes("extrabold") || rest.includes("800")) weight = "800";
        else if (rest.includes("black") || rest.includes("900")) weight = "900";
        else if (rest.includes("var") || rest.includes("variable")) weight = "100 900";

        fontRules.push(
          `@font-face { font-family: "${family}"; font-weight: ${weight}; font-style: ${style}; font-display: swap; src: url("data:${mime};base64,${b64}") format("${format}"); }`
        );
      } catch (err) {
        warnings.push(`Could not read font ${f}: ${String(err)}`);
      }
    }
  }

  // Load reusable HTML partials from components/
  const components = new Map<string, string>();
  if (project.componentsDir && existsSync(project.componentsDir)) {
    for (const f of readdirSync(project.componentsDir).sort()) {
      const ext = extname(f).toLowerCase();
      if (ext !== ".html" && ext !== ".svg") continue;
      const full = join(project.componentsDir, f);
      try {
        if (statSync(full).isFile()) {
          components.set(basename(f, ext), readFileSync(full, "utf8"));
        }
      } catch {
        // ignore unreadable component
      }
    }
  }

  return {
    tokensCss,
    fontsCss: fontRules.join("\n"),
    components,
    projectDir: project.dirPath,
    assetsDir: project.assetsDir,
    warnings,
  };
}

/**
 * Expand <nigma-use name="button" label="Save" /> or <nigma-use name="card">...</nigma-use>
 * using components/<name>.html with {{prop}} and {{slot}} substitution (depth-limited).
 */
function expandComponents(
  html: string,
  components: Map<string, string>,
  warnings: string[],
  depth = 0
): string {
  if (components.size === 0 || depth > 5 || !html.includes("<nigma-use")) {
    return html;
  }

  const tagRe =
    /<nigma-use\b([^>]*?)(?:\/>|>([\s\S]*?)<\/nigma-use>)/gi;

  const replaced = html.replace(tagRe, (_match, rawAttrs: string, slot: string = "") => {
    const attrs: Record<string, string> = {};
    const attrRe = /([a-zA-Z0-9_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let m: RegExpExecArray | null;
    while ((m = attrRe.exec(rawAttrs)) !== null) {
      attrs[m[1]!] = m[2] ?? m[3] ?? "";
    }
    const name = attrs.name;
    if (!name) {
      warnings.push("<nigma-use> missing name attribute.");
      return "";
    }
    const tpl = components.get(name);
    if (!tpl) {
      warnings.push(`Component "${name}" not found in components/.`);
      return `<!-- missing component: ${name} -->`;
    }
    let out = tpl.replace(/\{\{\s*slot\s*\}\}/g, slot);
    out = out.replace(/\{\{\s*([a-zA-Z0-9_-]+)\s*\}\}/g, (_m2, key: string) => {
      return attrs[key] ?? "";
    });
    return out;
  });

  if (replaced !== html) {
    return expandComponents(replaced, components, warnings, depth + 1);
  }
  return replaced;
}

function resolveLocalAsset(
  rawUrl: string,
  frameDir: string,
  ctx: ProjectBuildContext,
  warnings: string[]
): string | null {
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.startsWith("data:") ||
    trimmed.startsWith("http://") ||
    trimmed.startsWith("https://") ||
    trimmed.startsWith("#") ||
    trimmed.startsWith("//")
  ) {
    return null;
  }
  const cleanPath = trimmed.split(/[?#]/)[0]!;
  const candidates = [
    resolve(frameDir, cleanPath),
    resolve(ctx.projectDir, cleanPath),
    ...(ctx.assetsDir ? [resolve(ctx.assetsDir, cleanPath)] : []),
  ];

  for (const cand of candidates) {
    // Ensure path stays inside project directory
    if (!cand.startsWith(resolve(ctx.projectDir))) continue;
    if (!existsSync(cand)) continue;
    try {
      const st = statSync(cand);
      if (!st.isFile()) continue;
      if (st.size > LIMITS.MAX_ASSET_BYTES) {
        warnings.push(`Asset ${cleanPath} exceeds limit (${st.size} bytes).`);
        return null;
      }
      const ext = extname(cand).toLowerCase();
      const mime = MIME_MAP[ext];
      if (!mime) return null;
      const b64 = readFileSync(cand).toString("base64");
      return `data:${mime};base64,${b64}`;
    } catch {
      return null;
    }
  }
  warnings.push(`Missing local asset: ${cleanPath}`);
  return null;
}

function inlineLocalAssets(
  html: string,
  frameDir: string,
  ctx: ProjectBuildContext,
  warnings: string[]
): string {
  // Inline <img src="..."> and <image href="...">
  let out = html.replace(
    /(<(?:img|image|source)\b[^>]*?\b(?:src|href|xlink:href)\s*=\s*)(["'])([^"']+)\2/gi,
    (full, prefix: string, q: string, url: string) => {
      const dataUri = resolveLocalAsset(url, frameDir, ctx, warnings);
      return dataUri ? `${prefix}${q}${dataUri}${q}` : full;
    }
  );

  // Inline CSS url(...)
  out = out.replace(
    /url\(\s*(["']?)([^"')]+)\1\s*\)/gi,
    (full, _q: string, url: string) => {
      const dataUri = resolveLocalAsset(url, frameDir, ctx, warnings);
      return dataUri ? `url("${dataUri}")` : full;
    }
  );

  return out;
}

function stripDangerousTags(html: string): string {
  return html
    .replace(/<script\b[\s\S]*?<\/script>/gi, "")
    .replace(/<script\b[^>]*\/>/gi, "")
    .replace(/<iframe\b[\s\S]*?<\/iframe>/gi, "")
    .replace(/<object\b[\s\S]*?<\/object>/gi, "")
    .replace(/<embed\b[^>]*>/gi, "")
    .replace(/<base\b[^>]*>/gi, "")
    .replace(/<meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, "");
}

function parseMetaFromHtml(html: string): {
  title?: string;
  w?: number;
  h?: number;
  x?: number;
  y?: number;
} {
  const res: { title?: string; w?: number; h?: number; x?: number; y?: number } = {};
  // Only match <title> inside <head> if present (avoid inline SVG <title>)
  const headMatch = html.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i);
  const head = headMatch ? headMatch[1]! : html.slice(0, 2048);
  const titleMatch = head.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch) {
    res.title = titleMatch[1]!.replace(/\s+/g, " ").trim();
  }
  const nigmaMeta = head.match(
    /<meta\b[^>]*name\s*=\s*["']nigma["'][^>]*content\s*=\s*["']([^"']+)["'][^>]*>/i
  ) || head.match(
    /<meta\b[^>]*content\s*=\s*["']([^"']+)["'][^>]*name\s*=\s*["']nigma["'][^>]*>/i
  );
  if (nigmaMeta) {
    const content = nigmaMeta[1]!;
    const sizeMatch = content.match(/(\d+)\s*[xX]\s*(\d+)/);
    if (sizeMatch) {
      res.w = Number(sizeMatch[1]);
      res.h = Number(sizeMatch[2]);
    }
    const atMatch = content.match(/at\s*=\s*(-?\d+)\s*,\s*(-?\d+)/i);
    if (atMatch) {
      res.x = Number(atMatch[1]);
      res.y = Number(atMatch[2]);
    }
  }
  return res;
}

function parseMetaFromSvg(svg: string): { title?: string; w: number; h: number } {
  const titleMatch = svg.match(/<svg\b[^>]*>[\s\S]{0,400}?<title\b[^>]*>([\s\S]*?)<\/title>/i);
  const openTag = svg.match(/<svg\b([^>]*)>/i)?.[1] || "";
  const wAttr = openTag.match(/\bwidth\s*=\s*["']([^"']+)["']/i)?.[1];
  const hAttr = openTag.match(/\bheight\s*=\s*["']([^"']+)["']/i)?.[1];
  const vbAttr = openTag.match(/\bviewBox\s*=\s*["']([^"']+)["']/i)?.[1];

  let w = parseSvgNumber(wAttr);
  let h = parseSvgNumber(hAttr);

  if ((!w || !h) && vbAttr) {
    const parts = vbAttr.trim().split(/[\s,]+/).map(Number);
    if (parts.length === 4 && Number.isFinite(parts[2]) && Number.isFinite(parts[3])) {
      if (!w && parts[2]! > 0) w = parts[2]!;
      if (!h && parts[3]! > 0) h = parts[3]!;
    }
  }
  return {
    title: titleMatch ? titleMatch[1]!.replace(/\s+/g, " ").trim() : undefined,
    w: clampDim(w, 800),
    h: clampDim(h, 600),
  };
}

export function compileFrame(
  frame: DiscoveredFrame,
  ctx: ProjectBuildContext,
  autoX: number,
  autoY: number
): CompileResult {
  const warnings: string[] = [];
  let title = frame.frameJson.title || cleanDisplayName(frame.id);
  let w = frame.frameJson.w || 0;
  let h = frame.frameJson.h || 0;
  let x = typeof frame.frameJson.x === "number" ? frame.frameJson.x : autoX;
  let y = typeof frame.frameJson.y === "number" ? frame.frameJson.y : autoY;
  let compiledHtml = "";
  let error: string | undefined;

  try {
    if (frame.kind === "image") {
      const buf = readFileSync(frame.entryFile);
      if (buf.length > LIMITS.MAX_ASSET_BYTES) {
        throw new Error(`Image exceeds ${LIMITS.MAX_ASSET_BYTES} bytes.`);
      }
      const ext = extname(frame.entryFile).toLowerCase();
      const mime = MIME_MAP[ext] || "image/png";
      const dims = readImageDimensions(buf, ext);
      w = clampDim(w || dims.w, 1200);
      h = clampDim(h || dims.h, 800);
      const b64 = buf.toString("base64");
      compiledHtml = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}"><style>html,body{margin:0;padding:0;width:${w}px;height:${h}px;overflow:hidden;background:#fff}img{display:block;width:100%;height:100%;object-fit:contain}</style></head><body><img src="data:${mime};base64,${b64}" alt=""></body></html>`;
    } else if (frame.kind === "svg") {
      const rawSvg = readFileSync(frame.entryFile, "utf8");
      const svgMeta = parseMetaFromSvg(rawSvg);
      if (!frame.frameJson.title && svgMeta.title) title = svgMeta.title;
      w = clampDim(w || svgMeta.w, 800);
      h = clampDim(h || svgMeta.h, 600);
      const cleaned = stripDangerousTags(
        rawSvg
          .replace(/^\s*<\?xml[^>]*\?>/i, "")
          .replace(/<!DOCTYPE[^>]*>/i, "")
      );
      const inlined = inlineLocalAssets(cleaned, frame.dirPath, ctx, warnings);
      const sharedCss = [ctx.fontsCss, ctx.tokensCss].filter(Boolean).join("\n");
      compiledHtml = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}"><style>${sharedCss}\nhtml,body{margin:0;padding:0;width:${w}px;height:${h}px;overflow:hidden}svg{display:block;width:100%;height:100%}</style></head><body>${inlined}</body></html>`;
    } else {
      const rawHtml = readFileSync(frame.entryFile, "utf8");
      const htmlMeta = parseMetaFromHtml(rawHtml);
      if (!frame.frameJson.title && htmlMeta.title) title = htmlMeta.title;
      if (!w && htmlMeta.w) w = htmlMeta.w;
      if (!h && htmlMeta.h) h = htmlMeta.h;
      if (typeof frame.frameJson.x !== "number" && typeof htmlMeta.x === "number") x = htmlMeta.x;
      if (typeof frame.frameJson.y !== "number" && typeof htmlMeta.y === "number") y = htmlMeta.y;
      w = clampDim(w, 1200);
      h = clampDim(h, 800);

      let body = expandComponents(rawHtml, ctx.components, warnings);
      body = stripDangerousTags(body);
      // Warn about external <link> tags that won't load under strict CSP
      if (/<link\b[^>]*rel\s*=\s*["']stylesheet["']/i.test(body)) {
        warnings.push("External <link rel=\"stylesheet\"> is blocked by frame CSP. Put shared styles in tokens.css or use `sadeem nigma capture`.");
        body = body.replace(/<link\b[^>]*>/gi, "");
      }
      body = inlineLocalAssets(body, frame.dirPath, ctx, warnings);

      const injectedHead = `<meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}"><style>${ctx.fontsCss}\n${ctx.tokensCss}\nhtml{overflow:hidden!important}</style>`;

      if (/<head\b[^>]*>/i.test(body)) {
        compiledHtml = body.replace(/<head\b[^>]*>/i, (m) => `${m}\n${injectedHead}`);
      } else if (/<html\b[^>]*>/i.test(body)) {
        compiledHtml = body.replace(/<html\b[^>]*>/i, (m) => `${m}<head>${injectedHead}</head>`);
      } else {
        compiledHtml = `<!doctype html><html><head><meta charset="utf-8">${injectedHead}</head><body>${body}</body></html>`;
      }
    }

    if (Buffer.byteLength(compiledHtml, "utf8") > LIMITS.MAX_FRAME_HTML_BYTES) {
      throw new Error(
        `Compiled frame exceeds ${Math.round(LIMITS.MAX_FRAME_HTML_BYTES / 1024 / 1024)} MB limit.`
      );
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    w = clampDim(w, 480);
    h = clampDim(h, 240);
    const safeErr = error.replace(/[<>&]/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[c]!));
    compiledHtml = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${FRAME_CSP}"><style>body{margin:0;padding:24px;font:14px/1.5 system-ui,sans-serif;background:#fef2f2;color:#991b1b;display:flex;flex-direction:column;justify-content:center;height:100vh;box-sizing:border-box}b{margin-bottom:6px}</style></head><body><b>Frame Error: ${title}</b><div>${safeErr}</div></body></html>`;
  }

  const hash = createHash("sha1")
    .update(compiledHtml)
    .update(`|${w}x${h}`)
    .digest("hex")
    .slice(0, 16);

  return {
    html: compiledHtml,
    meta: {
      id: frame.id,
      title,
      kind: frame.kind,
      w,
      h,
      x,
      y,
      hash,
      src: `data/f/${hash}.html`,
      sourcePath: frame.entryFile,
      from: frame.frameJson.from,
      warnings,
      error,
    },
  };
}
