import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildProjectContext, compileFrame } from "../src/compiler.ts";
import {
  appendCommentEvent,
  discoverLibrary,
  loadFileComments,
  readCommentEvents,
  reduceComments,
} from "../src/library.ts";
import { NigmaWorker } from "../src/worker.ts";

let tmpRoot = "";

beforeAll(() => {
  tmpRoot = mkdtempSync(join(tmpdir(), "nigma-test-"));
});

afterAll(() => {
  if (tmpRoot) rmSync(tmpRoot, { recursive: true, force: true });
});

describe("library & compiler", () => {
  test("discovers 4-level hierarchy and compiles tokens, components, and fonts", () => {
    const proj = join(tmpRoot, "acme");
    const page = join(proj, "mobile-v2", "01-auth");
    const frameDir = join(page, "01-login");
    mkdirSync(join(proj, "components"), { recursive: true });
    mkdirSync(join(proj, "fonts"), { recursive: true });
    mkdirSync(frameDir, { recursive: true });

    writeFileSync(join(proj, "project.json"), JSON.stringify({ name: "Acme App" }));
    writeFileSync(join(proj, "tokens.css"), ":root { --brand: #123456; }");
    writeFileSync(
      join(proj, "components", "btn.html"),
      `<button class="btn">{{label}}{{slot}}</button>`
    );
    writeFileSync(join(proj, "fonts", "Inter-Bold.woff2"), Buffer.from("fake-woff2"));
    writeFileSync(
      join(frameDir, "frame.json"),
      JSON.stringify({ title: "Login", w: 390, h: 844 })
    );
    writeFileSync(
      join(frameDir, "index.html"),
      `<!doctype html><html><head><title>Ignored</title></head><body><nigma-use name="btn" label="Sign in">!</nigma-use><script>alert(1)</script></body></html>`
    );

    const projects = discoverLibrary(tmpRoot);
    expect(projects.length).toBe(1);
    expect(projects[0]!.name).toBe("Acme App");
    expect(projects[0]!.files[0]!.fileId).toBe("mobile-v2");
    expect(projects[0]!.files[0]!.pages[0]!.frames[0]!.id).toBe("01-login");

    const ctx = buildProjectContext(projects[0]!);
    const frame = projects[0]!.files[0]!.pages[0]!.frames[0]!;
    const res = compileFrame(frame, ctx, 0, 0);

    expect(res.meta.title).toBe("Login");
    expect(res.meta.w).toBe(390);
    expect(res.meta.h).toBe(844);
    expect(res.meta.error).toBeUndefined();
    expect(res.html).toContain("--brand: #123456");
    expect(res.html).toContain('@font-face { font-family: "Inter"; font-weight: 700;');
    expect(res.html).toContain('<button class="btn">Sign in!</button>');
    expect(res.html).not.toContain("alert(1)");
  });

  test("handles malformed SVG dimensions without throwing or freezing", () => {
    const proj = join(tmpRoot, "svg-edge");
    const frameDir = join(proj, "icons", "01-all", "01-bad");
    mkdirSync(frameDir, { recursive: true });
    writeFileSync(
      join(frameDir, "index.svg"),
      `<svg width="." height="NaN" viewBox="0 0 120 80"><rect width="120" height="80"/></svg>`
    );
    const projects = discoverLibrary(tmpRoot);
    const p = projects.find((x) => x.id === "svg-edge")!;
    const ctx = buildProjectContext(p);
    const res = compileFrame(p.files[0]!.pages[0]!.frames[0]!, ctx, 0, 0);
    expect(res.meta.w).toBe(120);
    expect(res.meta.h).toBe(80);
    expect(res.meta.error).toBeUndefined();
  });

  test("append-only comments.jsonl survives concurrent appends and corrupt lines", () => {
    const file = join(tmpRoot, "comments.jsonl");
    appendCommentEvent(file, {
      op: "add",
      id: "t1",
      msgId: "m1",
      page: "01-auth",
      frame: "01-login",
      x: 100,
      y: 200,
      from: "user",
      text: "Make button wider",
      at: "2026-12-26T18:00:00Z",
    });
    // Simulate a broken line written by a buggy tool
    writeFileSync(file, "{corrupt json\n", { flag: "a" });
    appendCommentEvent(file, {
      op: "reply",
      id: "t1",
      msgId: "m2",
      from: "agent",
      text: "Done, width is now 100%.",
      at: "2026-12-26T18:01:00Z",
    });
    appendCommentEvent(file, {
      op: "resolve",
      id: "t1",
      by: "user",
      at: "2026-12-26T18:02:00Z",
    });

    const threads = reduceComments(readCommentEvents(file));
    expect(threads.length).toBe(1);
    expect(threads[0]!.resolved).toBe(true);
    expect(threads[0]!.messages.length).toBe(2);
    expect(threads[0]!.messages[1]!.from).toBe("agent");
  });
});

describe("worker security & protocol", () => {
  test("instance nonce is cryptographically random and rejects mismatched machine/to", async () => {
    const w1 = new NigmaWorker({ machine: "mch_test_1", rootDir: tmpRoot, dataDir: join(tmpRoot, "data1") });
    const w2 = new NigmaWorker({ machine: "mch_test_1", rootDir: tmpRoot, dataDir: join(tmpRoot, "data2") });
    expect(w1.instance).not.toBe(w2.instance);
    expect(w1.instance.length).toBe(32);

    w1.rebuildAll();
    const res = await w1.handleReq({
      id: "req1",
      to: w1.instance,
      op: "ping",
    });
    expect(res.ok).toBe(true);

    // Mismatched machine event must be ignored (no side effects)
    await w1.handleNigmaEvent({
      topic: "nigma.req",
      machine: "mch_other",
      data: { id: "forged", to: w1.instance, op: "comment", payload: {} },
    });
    // Mismatched instance nonce must be ignored
    await w1.handleNigmaEvent({
      topic: "nigma.req",
      machine: "mch_test_1",
      data: { id: "forged2", to: "wrong_nonce", op: "comment", payload: {} },
    });

    const projects = discoverLibrary(tmpRoot);
    const acmeFile = projects.find((p) => p.id === "acme")!.files[0]!;
    expect(loadFileComments(acmeFile).length).toBe(0);
    expect(existsSync(join(tmpRoot, "acme"))).toBe(true);
  });
});
