import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  renderHtmlToPdf,
  renderHtmlToPng,
  renderPageToBoardPdf,
} from "./browser.ts";
import { EXPORTS_DIR, LIMITS } from "./config.ts";
import { safeId } from "./library.ts";
import type { CompiledFrameMeta } from "./types.ts";

export type ExportFormat = "png" | "pdf" | "svg" | "html";

export interface ExportResult {
  name: string;
  path: string;
  url: string;
  bytes: number;
}

export function sweepExports(dir = EXPORTS_DIR): void {
  if (!existsSync(dir)) return;
  const now = Date.now();
  const entries = readdirSync(dir)
    .map((name) => {
      const full = join(dir, name);
      try {
        const st = statSync(full);
        return { name, full, mtime: st.mtimeMs, isFile: st.isFile() };
      } catch {
        return null;
      }
    })
    .filter((e): e is NonNullable<typeof e> => Boolean(e && e.isFile))
    .sort((a, b) => b.mtime - a.mtime);

  entries.forEach((e, idx) => {
    if (idx >= LIMITS.EXPORT_MAX_FILES || now - e.mtime > LIMITS.EXPORT_MAX_AGE_MS) {
      try {
        unlinkSync(e.full);
      } catch {
        // ignore
      }
    }
  });
}

export async function exportFrame(
  projectId: string,
  fileId: string,
  frame: CompiledFrameMeta,
  compiledHtml: string,
  format: ExportFormat,
  outDir = EXPORTS_DIR
): Promise<ExportResult> {
  mkdirSync(outDir, { recursive: true });
  const prefix = `${safeId(projectId)}-${safeId(fileId)}-${safeId(frame.id)}-${Date.now().toString(36)}`;
  const name = `${prefix}.${format}`;
  const outPath = join(outDir, name);

  if (format === "html") {
    writeFileSync(outPath, compiledHtml, "utf8");
  } else if (format === "svg") {
    if (frame.kind === "svg" && existsSync(frame.sourcePath)) {
      writeFileSync(outPath, readFileSync(frame.sourcePath));
    } else {
      // Render vector PDF via browser, then convert to clean SVG via pdftocairo
      const pdfBuf = await renderHtmlToPdf(compiledHtml, frame.w, frame.h);
      const tmpPdf = `${outPath}.tmp.pdf`;
      writeFileSync(tmpPdf, pdfBuf);
      try {
        execFileSync("pdftocairo", ["-svg", tmpPdf, outPath], {
          stdio: "pipe",
          timeout: 30000,
        });
      } finally {
        try { unlinkSync(tmpPdf); } catch { /* ignore */ }
      }
    }
  } else if (format === "png") {
    const pngBuf = await renderHtmlToPng(compiledHtml, frame.w, frame.h, 2);
    writeFileSync(outPath, pngBuf);
  } else if (format === "pdf") {
    const pdfBuf = await renderHtmlToPdf(compiledHtml, frame.w, frame.h);
    writeFileSync(outPath, pdfBuf);
  } else {
    throw new Error(`Unsupported export format: ${format}`);
  }

  if (outDir === EXPORTS_DIR) sweepExports(EXPORTS_DIR);
  const bytes = statSync(outPath).size;
  return {
    name,
    path: outPath,
    url: `data/exports/${name}`,
    bytes,
  };
}

export async function exportPagePdf(
  projectId: string,
  fileId: string,
  pageId: string,
  frames: Array<{ meta: CompiledFrameMeta; html: string }>,
  outDir = EXPORTS_DIR
): Promise<ExportResult> {
  if (frames.length === 0) {
    throw new Error("Page has no frames to export.");
  }
  mkdirSync(outDir, { recursive: true });
  const prefix = `${safeId(projectId)}-${safeId(fileId)}-${safeId(pageId)}-${Date.now().toString(36)}`;
  const name = `${prefix}.pdf`;
  const outPath = join(outDir, name);

  const pdfBuf = await renderPageToBoardPdf(
    frames.map((f) => ({
      title: f.meta.title,
      html: f.html,
      w: f.meta.w,
      h: f.meta.h,
    }))
  );
  writeFileSync(outPath, pdfBuf);
  if (outDir === EXPORTS_DIR) sweepExports(EXPORTS_DIR);
  return {
    name,
    path: outPath,
    url: `data/exports/${name}`,
    bytes: statSync(outPath).size,
  };
}
