import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { captureUrlToStaticFrame, checkBrowser, renderHtmlToPng } from "./browser.ts";
import { buildProjectContext, compileFrame } from "./compiler.ts";
import { NIGMA_HOME } from "./config.ts";
import { exportFrame, exportPagePdf, type ExportFormat } from "./exporter.ts";
import { importAsset } from "./importer.ts";
import {
  appendCommentEvent,
  cleanDisplayName,
  discoverLibrary,
  findCommentsPathByThreadId,
  loadFileComments,
  safeId,
  type DiscoveredFile,
  type DiscoveredFrame,
  type DiscoveredPage,
  type DiscoveredProject,
} from "./library.ts";
import { sadeemPub } from "./sadeem.ts";

const HELP = `sadeem nigma - agent design CLI for Sadeem (library: ${NIGMA_HOME})

Usage:
  sadeem nigma init <project> [file] [page]          Create a new project scaffold with tokens.css
  sadeem nigma list [--json]                         List projects, files, pages, frames, and open comments
  sadeem nigma check [project[/file[/page[/frame]]]] Validate frames, assets, fonts, and components
  sadeem nigma render <target> [--out <path>] [--scale 2]
                                                     Render frame(s) to PNG so you can visually inspect them
  sadeem nigma capture <url> --to <project/file/page/frame> [--width 1440] [--height 900] [--wait <sel>] [--dark] [--full]
                                                     Freeze a live app route (shadcn/React/Tailwind/Rails) into a static frame
  sadeem nigma import <path> --to <project/file[/page]>
                                                     Import .fig, .pdf, .svg, .png, .jpg, or .webp
  sadeem nigma export <target> --format png|pdf|svg|html [--out <dir>]
                                                     Export a frame or page
  sadeem nigma comments [project/file] [--open] [--json]
                                                     Read comment threads
  sadeem nigma reply <project/file> <thread-id> <text>
                                                     Append an agent reply to a comment thread
  sadeem nigma open <project/file[/page[/frame]]>    Focus the Nigma canvas on this target
  sadeem nigma status                                Check library path and browser renderer status
`;

function parseFlags(argv: string[]): { pos: string[]; flags: Record<string, string | boolean> } {
  const pos: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      pos.push(a);
    }
  }
  return { pos, flags };
}

interface TargetMatch {
  project: DiscoveredProject;
  file?: DiscoveredFile;
  page?: DiscoveredPage;
  frame?: DiscoveredFrame;
}

function resolveTarget(spec: string): TargetMatch {
  const parts = spec.split("/").filter(Boolean);
  const projects = discoverLibrary(NIGMA_HOME);
  const project = projects.find((p) => p.id === parts[0]);
  if (!project) throw new Error(`Project not found: ${parts[0] || "(empty)"}`);
  if (parts.length === 1) return { project };
  const file = project.files.find((f) => f.fileId === parts[1]);
  if (!file) throw new Error(`File not found: ${parts[0]}/${parts[1]}`);
  if (parts.length === 2) return { project, file };
  const page = file.pages.find((pg) => pg.id === parts[2]);
  if (!page) throw new Error(`Page not found: ${parts[0]}/${parts[1]}/${parts[2]}`);
  if (parts.length === 3) return { project, file, page };
  const frame = page.frames.find((fr) => fr.id === parts[3]);
  if (!frame) throw new Error(`Frame not found: ${spec}`);
  return { project, file, page, frame };
}

function collectFrames(target?: string): Array<{
  project: DiscoveredProject;
  file: DiscoveredFile;
  page: DiscoveredPage;
  frame: DiscoveredFrame;
}> {
  const out: Array<{
    project: DiscoveredProject;
    file: DiscoveredFile;
    page: DiscoveredPage;
    frame: DiscoveredFrame;
  }> = [];

  if (!target) {
    for (const project of discoverLibrary(NIGMA_HOME)) {
      for (const file of project.files) {
        for (const page of file.pages) {
          for (const frame of page.frames) {
            out.push({ project, file, page, frame });
          }
        }
      }
    }
    return out;
  }

  const m = resolveTarget(target);
  const files = m.file ? [m.file] : m.project.files;
  for (const file of files) {
    const pages = m.page ? [m.page] : file.pages;
    for (const page of pages) {
      const frames = m.frame ? [m.frame] : page.frames;
      for (const frame of frames) {
        out.push({ project: m.project, file, page, frame });
      }
    }
  }
  return out;
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "-h" || cmd === "--help" || cmd === "help") {
    console.log(HELP);
    return;
  }

  const { pos, flags } = parseFlags(rest);

  if (cmd === "status") {
    const browser = await checkBrowser();
    const projects = discoverLibrary(NIGMA_HOME);
    const out = {
      nigmaHome: NIGMA_HOME,
      projectsCount: projects.length,
      browser,
    };
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (cmd === "init") {
    const projectId = safeId(pos[0] || "");
    if (!projectId) throw new Error("Usage: sadeem nigma init <project> [file] [page]");
    const fileId = safeId(pos[1] || "design");
    const pageId = safeId(pos[2] || "01-screens");

    const projDir = join(NIGMA_HOME, projectId);
    const fileDir = join(projDir, fileId);
    const pageDir = join(fileDir, pageId);
    mkdirSync(join(projDir, "fonts"), { recursive: true });
    mkdirSync(join(projDir, "assets"), { recursive: true });
    mkdirSync(join(projDir, "components"), { recursive: true });
    mkdirSync(pageDir, { recursive: true });

    if (!existsSync(join(projDir, "project.json"))) {
      writeFileSync(
        join(projDir, "project.json"),
        JSON.stringify({ name: cleanDisplayName(projectId) }, null, 2) + "\n"
      );
    }
    if (!existsSync(join(projDir, "tokens.css"))) {
      writeFileSync(
        join(projDir, "tokens.css"),
        `:root {\n  --bg: #ffffff;\n  --surface: #f8fafc;\n  --ink: #0f172a;\n  --muted: #64748b;\n  --accent: #1d4ed8;\n}\n`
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
    console.log(`Initialized ${pageDir}`);
    return;
  }

  if (cmd === "list") {
    const projects = discoverLibrary(NIGMA_HOME);
    if (flags.json) {
      const data = projects.map((p) => ({
        id: p.id,
        name: p.name,
        files: p.files.map((f) => ({
          id: f.id,
          name: f.name,
          openComments: loadFileComments(f).filter((c) => !c.resolved).length,
          pages: f.pages.map((pg) => ({
            id: pg.id,
            name: pg.name,
            frames: pg.frames.map((fr) => fr.id),
          })),
        })),
      }));
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    if (projects.length === 0) {
      console.log(`No projects in ${NIGMA_HOME}. Run: sadeem nigma init <project>`);
      return;
    }
    for (const p of projects) {
      console.log(`${p.id}/ (${p.name})`);
      for (const f of p.files) {
        const open = loadFileComments(f).filter((c) => !c.resolved).length;
        console.log(`  ${f.fileId}/ (${f.name})${open ? ` [${open} open comments]` : ""}`);
        for (const pg of f.pages) {
          console.log(`    ${pg.id}/ (${pg.frames.length} frames): ${pg.frames.map((fr) => fr.id).join(", ")}`);
        }
      }
    }
    return;
  }

  if (cmd === "check") {
    const items = collectFrames(pos[0]);
    const ctxCache = new Map<string, ReturnType<typeof buildProjectContext>>();
    let errors = 0;
    let warnings = 0;

    for (const item of items) {
      let ctx = ctxCache.get(item.project.id);
      if (!ctx) {
        ctx = buildProjectContext(item.project);
        ctxCache.set(item.project.id, ctx);
      }
      const res = compileFrame(item.frame, ctx, 0, 0);
      const id = `${item.file.id}/${item.page.id}/${item.frame.id}`;
      if (res.meta.error) {
        errors++;
        console.error(`ERROR ${id}: ${res.meta.error}`);
      }
      for (const w of res.meta.warnings) {
        warnings++;
        console.warn(`WARN  ${id}: ${w}`);
      }
    }
    console.log(`Checked ${items.length} frame(s): ${errors} error(s), ${warnings} warning(s).`);
    if (errors > 0) process.exit(1);
    return;
  }

  if (cmd === "render") {
    const target = pos[0];
    if (!target) throw new Error("Usage: sadeem nigma render <project/file/page[/frame]> [--out <path>] [--scale 2]");
    const items = collectFrames(target);
    if (items.length === 0) throw new Error("No frames matched target.");
    const scale = Number(flags.scale) || 2;
    const outArg = typeof flags.out === "string" ? resolve(flags.out) : null;

    for (const item of items) {
      const ctx = buildProjectContext(item.project);
      const compiled = compileFrame(item.frame, ctx, 0, 0);
      const png = await renderHtmlToPng(compiled.html, compiled.meta.w, compiled.meta.h, scale);
      const outPath =
        items.length === 1 && outArg && outArg.endsWith(".png")
          ? outArg
          : join(outArg || item.frame.dirPath, items.length === 1 && !outArg ? ".thumb.png" : `${item.frame.id}.png`);
      mkdirSync(resolve(outPath, ".."), { recursive: true });
      writeFileSync(outPath, png);
      // Also refresh .thumb.png inside folder frame for canvas thumbnails
      if (item.frame.isFolderFrame && outPath !== join(item.frame.dirPath, ".thumb.png")) {
        writeFileSync(join(item.frame.dirPath, ".thumb.png"), png);
      }
      console.log(outPath);
    }
    return;
  }

  if (cmd === "capture") {
    const url = pos[0];
    const to = typeof flags.to === "string" ? flags.to : "";
    if (!url || !to) {
      throw new Error(
        "Usage: sadeem nigma capture <url> --to <project/file/page/frame> [--width 1440] [--height 900] [--wait <sel>] [--dark] [--full]"
      );
    }
    const parts = to.split("/").filter(Boolean);
    if (parts.length !== 4) {
      throw new Error("--to must be <project>/<file>/<page>/<frame>");
    }
    const [projectId, fileId, pageId, frameId] = parts.map(safeId) as [string, string, string, string];
    const captured = await captureUrlToStaticFrame(url, {
      w: Number(flags.width) || 1440,
      h: Number(flags.height) || 900,
      waitSelector: typeof flags.wait === "string" ? flags.wait : undefined,
      dark: Boolean(flags.dark),
      fullPage: Boolean(flags.full),
    });

    const frameDir = join(NIGMA_HOME, projectId, fileId, pageId, frameId);
    mkdirSync(frameDir, { recursive: true });
    writeFileSync(join(frameDir, "index.html"), captured.html, "utf8");
    writeFileSync(join(frameDir, ".thumb.png"), captured.png);
    writeFileSync(
      join(frameDir, "frame.json"),
      JSON.stringify(
        {
          title: typeof flags.title === "string" ? flags.title : captured.title,
          w: captured.w,
          h: captured.h,
          kind: "html",
          from: url,
          updated_at: new Date().toISOString(),
        },
        null,
        2
      ) + "\n"
    );
    await sadeemPub("nigma.open", { project: projectId, file: fileId, page: pageId, frame: frameId });
    console.log(`Captured ${url} -> ${frameDir} (${captured.w}x${captured.h})`);
    return;
  }

  if (cmd === "import") {
    const src = pos[0];
    const to = typeof flags.to === "string" ? flags.to : "";
    if (!src || !to) {
      throw new Error("Usage: sadeem nigma import <file.fig|pdf|svg|png> --to <project/file[/page]>");
    }
    const parts = to.split("/").filter(Boolean);
    if (parts.length < 2) {
      throw new Error("--to must be <project>/<file> or <project>/<file>/<page>");
    }
    const res = await importAsset(resolve(src), {
      project: parts[0]!,
      file: parts[1]!,
      page: parts[2],
    });
    await sadeemPub("nigma.open", {
      project: res.project,
      file: res.file,
      page: res.page,
    });
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === "export") {
    const target = pos[0];
    const format = (typeof flags.format === "string" ? flags.format : "png") as ExportFormat;
    const outDir = typeof flags.out === "string" ? resolve(flags.out) : undefined;
    if (!target) throw new Error("Usage: sadeem nigma export <project/file/page[/frame]> --format png|pdf|svg|html [--out <dir>]");

    const m = resolveTarget(target);
    if (!m.file || !m.page) throw new Error("Target must include at least <project>/<file>/<page>.");
    const ctx = buildProjectContext(m.project);

    if (!m.frame && format === "pdf") {
      const items = m.page.frames.map((fr) => compileFrame(fr, ctx, 0, 0));
      const res = await exportPagePdf(
        m.project.id,
        m.file.fileId,
        m.page.id,
        items.map((c) => ({ meta: c.meta, html: c.html })),
        outDir
      );
      console.log(res.path);
      return;
    }

    const frames = m.frame ? [m.frame] : m.page.frames;
    for (const fr of frames) {
      const c = compileFrame(fr, ctx, 0, 0);
      const res = await exportFrame(m.project.id, m.file.fileId, c.meta, c.html, format, outDir);
      console.log(res.path);
    }
    return;
  }

  if (cmd === "comments") {
    const target = pos[0];
    const openOnly = Boolean(flags.open);
    const files: DiscoveredFile[] = [];
    if (target) {
      const m = resolveTarget(target);
      if (m.file) files.push(m.file);
      else files.push(...m.project.files);
    } else {
      for (const p of discoverLibrary(NIGMA_HOME)) files.push(...p.files);
    }

    const result = files.map((f) => ({
      file: f.id,
      threads: loadFileComments(f).filter((t) => (!openOnly || !t.resolved)),
    }));

    if (flags.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    for (const item of result) {
      if (item.threads.length === 0) continue;
      console.log(`=== ${item.file} ===`);
      for (const t of item.threads) {
        const el = t.element?.selector ? ` [${t.element.selector}]` : "";
        console.log(
          `[${t.resolved ? "RESOLVED" : "OPEN"}] #${t.id} on ${t.page}/${t.frame || "(canvas)"} @(${t.x},${t.y})${el}`
        );
        for (const msg of t.messages) {
          console.log(`  ${msg.from}: ${msg.text}`);
        }
      }
    }
    return;
  }

  if (cmd === "reply") {
    const [fileSpec, threadId, ...msgParts] = pos;
    const text = msgParts.join(" ").trim();
    if (!fileSpec || !threadId || !text) {
      throw new Error("Usage: sadeem nigma reply <project/file> <thread-id> <text>");
    }
    const m = resolveTarget(fileSpec);
    if (!m.file) throw new Error("Specify <project>/<file>.");
    const path = findCommentsPathByThreadId(m.file, threadId);
    if (!path) throw new Error(`Thread not found: ${threadId}`);
    appendCommentEvent(path, {
      op: "reply",
      id: threadId,
      msgId: `${Date.now().toString(36)}`,
      from: typeof flags.from === "string" ? flags.from : "agent",
      text,
      at: new Date().toISOString(),
    });
    console.log(`Replied to #${threadId}`);
    return;
  }

  if (cmd === "open") {
    const target = pos[0];
    if (!target) throw new Error("Usage: sadeem nigma open <project/file[/page[/frame]]>");
    const parts = target.split("/").filter(Boolean);
    const ok = await sadeemPub("nigma.open", {
      project: parts[0],
      file: parts[1],
      page: parts[2],
      frame: parts[3],
    });
    if (!ok) throw new Error("Failed to publish nigma.open (is sadeem daemon running?).");
    console.log(`Opened ${target} in Nigma`);
    return;
  }

  throw new Error(`Unknown command: ${cmd}. Run \`sadeem nigma --help\`.`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
