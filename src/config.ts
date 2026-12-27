import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const PLUGIN_DIR = resolve(import.meta.dir, "..");
export const DATA_DIR = process.env.SADEEM_PLUGIN_DATA || join(PLUGIN_DIR, "data");
export const FRAMES_CACHE_DIR = join(DATA_DIR, "f");
export const THUMBS_CACHE_DIR = join(DATA_DIR, "t");
export const FILES_CACHE_DIR = join(DATA_DIR, "files");
export const EXPORTS_DIR = join(DATA_DIR, "exports");
export const SAMPLE_DIR = join(PLUGIN_DIR, "sample");

export const NIGMA_HOME = resolve(
  process.env.NIGMA_HOME || join(homedir(), "nigma")
);

export const SADEEM_DIR =
  process.env.SADEEM_PROFILE_DIR || join(homedir(), ".sadeem", "profiles", "default");
export const MACHINE_ID_PATH = join(SADEEM_DIR, "machine.id");

export const DEFAULT_BROWSER_WS =
  process.env.NIGMA_BROWSER_WS ||
  process.env.PW_SERVER ||
  "";

export const DEFAULT_CDP_URL = process.env.NIGMA_CDP_URL || "";

export const LIMITS = {
  MAX_PROJECTS: 64,
  MAX_FILES_PER_PROJECT: 64,
  MAX_PAGES_PER_FILE: 64,
  MAX_FRAMES_PER_PAGE: 200,
  MAX_FRAME_HTML_BYTES: 8 * 1024 * 1024, // 8 MB compiled HTML (includes embedded fonts/images)
  MAX_ASSET_BYTES: 4 * 1024 * 1024,      // 4 MB per single asset/font
  MAX_FRAME_DIM: 16384,                  // clamp frame w/h to 16384 px
  MIN_FRAME_DIM: 32,
  EXPORT_MAX_AGE_MS: 24 * 60 * 60 * 1000,
  EXPORT_MAX_FILES: 100,
} as const;

export function readMachineId(opts: { optional?: boolean } = {}): string {
  if (process.env.NIGMA_MACHINE_ID) return process.env.NIGMA_MACHINE_ID.trim();
  if (existsSync(MACHINE_ID_PATH)) {
    const id = readFileSync(MACHINE_ID_PATH, "utf8").trim();
    if (id) return id;
  }
  if (opts.optional) return "";
  throw new Error(
    `Missing ${MACHINE_ID_PATH}. Enroll this machine with Sadeem first, or set NIGMA_MACHINE_ID.`
  );
}
