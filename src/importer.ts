import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { decompress as zstdDecompress } from "fzstd";
import JSZip from "jszip";
import { compileSchema, decodeBinarySchema } from "kiwi-schema";
import { NIGMA_HOME } from "./config.ts";
import { cleanDisplayName, safeId } from "./library.ts";

export interface ImportResult {
  project: string;
  file: string;
  page: string;
  framesCreated: string[];
  warnings: string[];
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

function ensureProjectScaffold(projectId: string, fileId: string, pageId: string) {
  const projDir = join(NIGMA_HOME, projectId);
  const fileDir = join(projDir, fileId);
  const pageDir = join(fileDir, pageId);
  mkdirSync(pageDir, { recursive: true });
  if (!existsSync(join(projDir, "project.json"))) {
    writeFileSync(
      join(projDir, "project.json"),
      JSON.stringify({ name: cleanDisplayName(projectId) }, null, 2) + "\n"
    );
  }
  if (!existsSync(join(fileDir, "file.json"))) {
    writeFileSync(
      join(fileDir, "file.json"),
      JSON.stringify({ name: cleanDisplayName(fileId) }, null, 2) + "\n"
    );
  }
  if (!existsSync(join(pageDir, "page.json"))) {
    writeFileSync(
      join(pageDir, "page.json"),
      JSON.stringify({ name: cleanDisplayName(pageId) }, null, 2) + "\n"
    );
  }
  return { projDir, fileDir, pageDir };
}

export async function importAsset(
  sourcePath: string,
  target: { project: string; file: string; page?: string }
): Promise<ImportResult> {
  if (!existsSync(sourcePath)) {
    throw new Error(`Source file not found: ${sourcePath}`);
  }
  const ext = extname(sourcePath).toLowerCase();
  const stem = safeId(basename(sourcePath, ext));
  const projectId = safeId(target.project);
  const fileId = safeId(target.file);
  const pageId = safeId(target.page || "01-imported");

  if (IMAGE_EXTS.has(ext) || ext === ".svg") {
    const { pageDir } = ensureProjectScaffold(projectId, fileId, pageId);
    const frameDir = join(pageDir, stem);
    mkdirSync(frameDir, { recursive: true });
    const dst = join(frameDir, `index${ext}`);
    cpSync(sourcePath, dst);
    writeFileSync(
      join(frameDir, "frame.json"),
      JSON.stringify(
        {
          title: cleanDisplayName(stem),
          kind: ext === ".svg" ? "svg" : "image",
          from: sourcePath,
          updated_at: new Date().toISOString(),
        },
        null,
        2
      ) + "\n"
    );
    return {
      project: projectId,
      file: fileId,
      page: pageId,
      framesCreated: [stem],
      warnings: [],
    };
  }

  if (ext === ".pdf") {
    return importPdf(sourcePath, projectId, fileId, pageId, stem);
  }

  if (ext === ".fig") {
    return importFig(sourcePath, projectId, fileId);
  }

  throw new Error(
    `Unsupported import format "${ext}". Supported: .fig, .pdf, .svg, .png, .jpg, .webp, .gif.`
  );
}

function importPdf(
  sourcePath: string,
  projectId: string,
  fileId: string,
  pageId: string,
  stem: string
): ImportResult {
  const { pageDir } = ensureProjectScaffold(projectId, fileId, pageId);
  const tmpOut = join(pageDir, `.pdf-import-${Date.now()}`);
  mkdirSync(tmpOut, { recursive: true });
  const warnings: string[] = [];
  const framesCreated: string[] = [];

  try {
    execFileSync("pdftoppm", ["-png", "-r", "150", sourcePath, join(tmpOut, "page")], {
      stdio: "pipe",
      timeout: 60000,
    });
    const pngs = readdirSync(tmpOut)
      .filter((f) => f.endsWith(".png"))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

    for (let i = 0; i < pngs.length; i++) {
      const num = String(i + 1).padStart(2, "0");
      const frameId = `${num}-${stem}-p${i + 1}`;
      const frameDir = join(pageDir, frameId);
      mkdirSync(frameDir, { recursive: true });
      cpSync(join(tmpOut, pngs[i]!), join(frameDir, "index.png"));
      writeFileSync(
        join(frameDir, "frame.json"),
        JSON.stringify(
          {
            title: `${cleanDisplayName(stem)} - Page ${i + 1}`,
            kind: "image",
            from: sourcePath,
            updated_at: new Date().toISOString(),
          },
          null,
          2
        ) + "\n"
      );
      framesCreated.push(frameId);
    }
  } finally {
    execFileSync("rm", ["-rf", tmpOut]);
  }

  return {
    project: projectId,
    file: fileId,
    page: pageId,
    framesCreated,
    warnings,
  };
}

// ---------- Direct .fig (ZIP + fig-kiwi binary) Importer ----------

function decompressChunk(buf: Uint8Array): Uint8Array {
  // Zstandard magic: 28 B5 2F FD
  if (
    buf.length >= 4 &&
    buf[0] === 0x28 &&
    buf[1] === 0xb5 &&
    buf[2] === 0x2f &&
    buf[3] === 0xfd
  ) {
    return zstdDecompress(buf);
  }
  return new Uint8Array(inflateRawSync(buf));
}

function parseFigKiwi(raw: Uint8Array): Record<string, unknown> {
  const header = new TextDecoder().decode(raw.subarray(0, 8));
  if (header !== "fig-kiwi" && header !== "fig-jam.") {
    throw new Error(`Not a valid fig-kiwi stream (header="${header}").`);
  }
  const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
  let offset = 12; // 8-byte header + 4-byte version
  const chunks: Uint8Array[] = [];
  while (offset + 4 <= raw.byteLength) {
    const size = view.getUint32(offset, true);
    offset += 4;
    if (offset + size > raw.byteLength) break;
    chunks.push(raw.subarray(offset, offset + size));
    offset += size;
  }
  if (chunks.length < 2) {
    throw new Error("fig-kiwi file is missing schema or data chunk.");
  }
  const schemaBytes = decompressChunk(chunks[0]!);
  const dataBytes = decompressChunk(chunks[1]!);
  const schema = decodeBinarySchema(schemaBytes);
  const compiled = compileSchema(schema) as {
    decodeMessage: (data: Uint8Array) => Record<string, unknown>;
  };
  return compiled.decodeMessage(dataBytes);
}

interface FigNode {
  guid?: { sessionID: number; localID: number };
  parentIndex?: { guid?: { sessionID: number; localID: number }; position?: string };
  type?: string;
  name?: string;
  visible?: boolean;
  opacity?: number;
  size?: { x: number; y: number };
  transform?: { m00: number; m01: number; m02: number; m10: number; m11: number; m12: number };
  fillPaints?: Array<{
    type?: string;
    visible?: boolean;
    opacity?: number;
    color?: { r: number; g: number; b: number; a: number };
    image?: { hash?: Uint8Array };
  }>;
  strokePaints?: Array<{
    type?: string;
    visible?: boolean;
    color?: { r: number; g: number; b: number; a: number };
  }>;
  strokeWeight?: number;
  cornerRadius?: number;
  textData?: { characters?: string };
  fontSize?: number;
  fontName?: { family?: string; style?: string };
  textAlignHorizontal?: string;
  children: FigNode[];
}

function guidKey(g?: { sessionID: number; localID: number }): string {
  return g ? `${g.sessionID}:${g.localID}` : "";
}

function rgbaCss(c?: { r: number; g: number; b: number; a: number }, opacity = 1): string {
  if (!c) return "transparent";
  const r = Math.round((c.r || 0) * 255);
  const g = Math.round((c.g || 0) * 255);
  const b = Math.round((c.b || 0) * 255);
  const a = Math.max(0, Math.min(1, (c.a ?? 1) * opacity));
  return a >= 0.999 ? `rgb(${r},${g},${b})` : `rgba(${r},${g},${b},${a.toFixed(3)})`;
}

function escHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderFigNode(
  node: FigNode,
  imageMap: Map<string, string>,
  isRoot = false
): string {
  if (node.visible === false) return "";
  const w = Math.round(node.size?.x || 0);
  const h = Math.round(node.size?.y || 0);
  const x = isRoot ? 0 : Math.round(node.transform?.m02 || 0);
  const y = isRoot ? 0 : Math.round(node.transform?.m12 || 0);

  const styles: string[] = [
    "position:absolute",
    `left:${x}px`,
    `top:${y}px`,
  ];
  if (w > 0) styles.push(`width:${w}px`);
  if (h > 0) styles.push(`height:${h}px`);
  if (typeof node.opacity === "number" && node.opacity < 1) {
    styles.push(`opacity:${node.opacity.toFixed(3)}`);
  }
  if (node.cornerRadius && node.cornerRadius > 0) {
    styles.push(`border-radius:${Math.round(node.cornerRadius)}px`);
  } else if (node.type === "ELLIPSE") {
    styles.push("border-radius:9999px");
  }

  // Fills
  const fills = (node.fillPaints || []).filter((p) => p.visible !== false);
  let imgTag = "";
  for (const f of fills) {
    if (f.type === "SOLID" && f.color) {
      if (node.type === "TEXT") {
        styles.push(`color:${rgbaCss(f.color, f.opacity ?? 1)}`);
      } else {
        styles.push(`background:${rgbaCss(f.color, f.opacity ?? 1)}`);
      }
    } else if (f.type === "IMAGE" && f.image?.hash) {
      const hex = Buffer.from(f.image.hash).toString("hex");
      const assetRel = imageMap.get(hex);
      if (assetRel) {
        imgTag = `<img src="${assetRel}" style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover" alt="">`;
      }
    }
  }

  // Strokes
  const strokes = (node.strokePaints || []).filter((p) => p.visible !== false);
  if (strokes.length > 0 && strokes[0]!.color) {
    const sw = Math.max(1, Math.round(node.strokeWeight || 1));
    styles.push(`border:${sw}px solid ${rgbaCss(strokes[0]!.color)}`);
  }

  if (node.type === "TEXT") {
    const fontSize = Math.round(node.fontSize || 14);
    const family = node.fontName?.family || "Inter, system-ui, sans-serif";
    const styleStr = (node.fontName?.style || "").toLowerCase();
    const weight = styleStr.includes("bold")
      ? 700
      : styleStr.includes("semi")
      ? 600
      : styleStr.includes("medium")
      ? 500
      : 400;
    styles.push(
      `font-family:"${family.replace(/"/g, "")}",Inter,system-ui,sans-serif`,
      `font-size:${fontSize}px`,
      `font-weight:${weight}`,
      "line-height:1.35",
      "white-space:pre-wrap"
    );
    if (node.textAlignHorizontal === "CENTER") styles.push("text-align:center");
    else if (node.textAlignHorizontal === "RIGHT") styles.push("text-align:right");
    const text = escHtml(node.textData?.characters || "");
    return `<div data-fig="${escHtml(node.name || "")}" style="${styles.join(";")}">${text}</div>`;
  }

  if (node.type === "FRAME" || isRoot) {
    styles.push("overflow:hidden");
  }

  const childrenHtml = node.children
    .map((c) => renderFigNode(c, imageMap, false))
    .join("");
  return `<div data-fig="${escHtml(node.name || "")}" style="${styles.join(";")}">${imgTag}${childrenHtml}</div>`;
}

async function importFig(
  sourcePath: string,
  projectId: string,
  fileId: string
): Promise<ImportResult> {
  const warnings: string[] = [];
  const framesCreated: string[] = [];
  const rawBuf = readFileSync(sourcePath);

  let canvasBytes: Uint8Array;
  const imageMap = new Map<string, string>(); // hex -> relative asset path
  const projDir = join(NIGMA_HOME, projectId);
  const assetsDir = join(projDir, "assets", "fig-images");

  // Check if ZIP (PK\x03\x04) or raw fig-kiwi
  if (rawBuf[0] === 0x50 && rawBuf[1] === 0x4b) {
    const zip = await JSZip.loadAsync(rawBuf);
    const canvasEntry = zip.file("canvas.fig");
    if (!canvasEntry) {
      throw new Error("ZIP archive does not contain canvas.fig.");
    }
    canvasBytes = await canvasEntry.async("uint8array");

    // Extract images/* into project assets/fig-images/
    const imgEntries = Object.keys(zip.files).filter((k) => k.startsWith("images/") && !zip.files[k]!.dir);
    if (imgEntries.length > 0) {
      mkdirSync(assetsDir, { recursive: true });
      for (const key of imgEntries) {
        const bytes = await zip.files[key]!.async("uint8array");
        const name = basename(key);
        const ext =
          bytes[0] === 0x89 && bytes[1] === 0x50
            ? ".png"
            : bytes[0] === 0xff && bytes[1] === 0xd8
            ? ".jpg"
            : ".png";
        const fileName = name.includes(".") ? name : `${name}${ext}`;
        writeFileSync(join(assetsDir, fileName), bytes);
        imageMap.set(name.replace(/\.[^.]+$/, ""), `assets/fig-images/${fileName}`);
      }
    }
  } else {
    canvasBytes = new Uint8Array(rawBuf);
  }

  const decoded = parseFigKiwi(canvasBytes);
  const nodeChanges = (decoded.nodeChanges as FigNode[] | undefined) || [];
  if (nodeChanges.length === 0) {
    throw new Error("No nodes found in .fig file.");
  }

  const byId = new Map<string, FigNode>();
  for (const n of nodeChanges) {
    n.children = [];
    const k = guidKey(n.guid);
    if (k) byId.set(k, n);
  }

  let docNode: FigNode | null = null;
  for (const n of nodeChanges) {
    if (n.type === "DOCUMENT") {
      docNode = n;
      continue;
    }
    const pk = guidKey(n.parentIndex?.guid);
    const parent = pk ? byId.get(pk) : undefined;
    if (parent) parent.children.push(n);
  }

  // Sort children by parentIndex.position
  for (const n of byId.values()) {
    n.children.sort((a, b) =>
      (a.parentIndex?.position || "").localeCompare(b.parentIndex?.position || "")
    );
  }

  const pages = (docNode?.children || []).filter((n) => n.type === "CANVAS");
  let firstPageId = "01-imported";

  for (let pi = 0; pi < pages.length; pi++) {
    const pg = pages[pi]!;
    const pageId = `${String(pi + 1).padStart(2, "0")}-${safeId(pg.name || `page-${pi + 1}`)}`;
    if (pi === 0) firstPageId = pageId;
    const { pageDir } = ensureProjectScaffold(projectId, fileId, pageId);
    writeFileSync(
      join(pageDir, "page.json"),
      JSON.stringify({ name: pg.name || `Page ${pi + 1}` }, null, 2) + "\n"
    );

    const topFrames = pg.children.filter(
      (c) =>
        c.visible !== false &&
        (c.type === "FRAME" || c.type === "COMPONENT" || c.type === "SECTION")
    );

    for (let fi = 0; fi < topFrames.length; fi++) {
      const fr = topFrames[fi]!;
      const frameId = `${String(fi + 1).padStart(2, "0")}-${safeId(fr.name || `frame-${fi + 1}`)}`;
      const frameDir = join(pageDir, frameId);
      mkdirSync(frameDir, { recursive: true });
      const w = Math.max(64, Math.round(fr.size?.x || 1200));
      const h = Math.max(64, Math.round(fr.size?.y || 800));
      const body = renderFigNode(fr, imageMap, true);
      const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="nigma" content="${w}x${h}">
<title>${escHtml(fr.name || frameId)}</title>
<style>*{box-sizing:border-box;margin:0}body{width:${w}px;height:${h}px;overflow:hidden;position:relative;background:#fff;font-family:Inter,system-ui,sans-serif}</style>
</head>
<body>${body}</body>
</html>`;
      writeFileSync(join(frameDir, "index.html"), html, "utf8");
      writeFileSync(
        join(frameDir, "frame.json"),
        JSON.stringify(
          {
            title: fr.name || cleanDisplayName(frameId),
            w,
            h,
            from: sourcePath,
            updated_at: new Date().toISOString(),
          },
          null,
          2
        ) + "\n"
      );
      framesCreated.push(`${pageId}/${frameId}`);
    }
  }

  if (framesCreated.length === 0) {
    warnings.push("No top-level frames found in .fig canvases. Export SVG/PNG from Figma if needed.");
  }

  return {
    project: projectId,
    file: fileId,
    page: firstPageId,
    framesCreated,
    warnings,
  };
}
