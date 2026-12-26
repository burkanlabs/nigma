# Nigma

Nigma is an agent-first design canvas for [Sadeem](https://sadeem.ai). Your coding agents draw screens, flows, and diagrams in `~/nigma/` (or freeze live React/shadcn/Tailwind routes with `nigma capture`); you zoom, comment, and export PNG, PDF, SVG, or HTML from desktop or phone.

Nigma is also the **reference Sadeem folder plugin**. If you want to build your own plugin, read the four files below to see every pattern in action.

## How a Sadeem Plugin Works

A Sadeem folder plugin lives in `~/.sadeem/plugins/<id>/` and needs only four things:

| Piece | File in Nigma | What it does |
| --- | --- | --- |
| **Manifest** | `manifest.json` | Declares `name`, `icon`, `view` (`full`, `drawer`, or `popup`), and an optional `run` script (`./run.sh`). |
| **Page + SDK** | `index.html`, `ui/*.js` | Served over Sadeem's E2EE stream in a sandbox frame. Loads `/.sadeem/sdk.js` for `sadeem.pub`, `sadeem.sub`, and `sadeem.theme`. Zero bundler - native Web Components. |
| **Worker** | `run.sh` -> `src/worker.ts` | Watches `~/nigma/`, writes static output into `data/` (atomic rename), and talks to the page via `sadeem pub` / `sadeem sub`. |
| **Agent Skill** | `SKILL.md` | Printed by `sadeem help nigma` so any coding agent learns the plugin and CLI automatically. |

### Key Patterns Used Here

- **Files for bulk data, events for hints:** Frames and split JSON indexes live in `data/` (fetched over E2EE). `sadeem pub` carries only small JSON messages (`nigma.changed`, `nigma.open`, `nigma.req` / `nigma.res`).
- **Machine + instance check:** Events reach all online machines of an account. The worker checks `ev.machine === ~/.sadeem/machine.id` and validates a random per-start `instance` nonce on every write order.
- **No sensitive data in state:** Designs and comments stay in local files (`~/nigma/`), never in `sadeem set`.
- **Event-driven sessions:** Subscribes to `session.*` instead of polling `sadeem session ls`.

## Install & Use

```sh
sadeem plugins install https://github.com/burkanlabs/nigma
```

1. Open the **Plugins** page in Sadeem and turn **Nigma** on. It appears in the left rail.
2. Link the agent CLI (optional): `ln -sf ~/.sadeem/plugins/nigma/bin/nigma ~/.local/bin/nigma`
3. Ask any agent to run `sadeem help nigma` and draw a screen.

```sh
nigma status                                             # Check ~/nigma/ and browser
nigma init acme mobile-v2 01-auth                        # Scaffold project -> file -> page
nigma check                                              # Validate frames, assets, fonts
nigma render sample/product-design/01-mobile-app/01-welcome
nigma capture http://localhost:5173/settings --to acme/web/01-main/settings
nigma import ./design.fig --to acme/imported             # Import .fig, .pdf, .svg, .png
nigma export sample/product-design/01-mobile-app/01-welcome --format png
```

## File Map

- `manifest.json`, `icon.svg`, `run.sh`: plugin entrypoints.
- `index.html`, `nigma.css`, `ui/`: zero-bundler Web Components (`store.js`, `sidebar.js`, `canvas.js`, `comments.js`, `hud.js`).
- `src/`: Bun + TypeScript worker, frame compiler, zero-config Chrome/CDP renderer, importer (`.fig`/PDF/SVG/image), exporter, and CLI.
- `sample/`: starter project seeded into `~/nigma/sample/` on first run.
- `dev-tools/serve.ts`: local dev server (`bun run dev` -> `http://127.0.0.1:5311/`).
- `tests/`: unit tests (`bun test`).

## Browser Rendering

PNG/PDF export, `nigma render`, and `nigma capture` auto-detect Chrome, Chromium, Brave, or Edge on Linux and macOS with zero setup. To use a remote browser instead, set `NIGMA_CDP_URL` or `NIGMA_BROWSER_WS`.

## Development

```sh
bun install
bun test
bun run dev
```
