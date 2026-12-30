---
name: nigma
description: Design canvas. Draw screens in ~/nigma/, capture any web page as a frame, import PDF, SVG and PNG files (Figma files in part), and reply to comments.
---

# Nigma - Design Canvas for Agents

Nigma lives centrally in `~/nigma/` using Figma's 4-level hierarchy: `project -> file -> page -> frame`.
Use `sadeem nigma <command>` for every workflow: inspect your own renders, capture live web pages, import assets, and reply to comments. Sadeem runs the command of this plugin, so nothing goes on your `PATH`.

## Directory Model

```
~/nigma/<project>/
  project.json                  { "name": "My App" }
  tokens.css                    shared CSS variables injected into all frames
  fonts/                        local .woff2/.ttf fonts (auto @font-face)
  assets/                       shared images/SVGs
  components/                   reusable HTML partials (<nigma-use name="btn" label="Save" />)
  <file>/
    file.json                   { "name": "Mobile V2" }
    <page>/
      page.json                 { "name": "01 Onboarding" }
      <frame>/
        frame.json              { "title": "Welcome", "w": 390, "h": 844 }
        index.html | .svg | .png
        comments.jsonl          append-only comment threads
```

## Core Commands

- **Scaffold a project:** `sadeem nigma init <project> [file] [page]`
- **List designs:** `sadeem nigma list [--json]`
- **Validate frames & assets:** `sadeem nigma check [project/file/page]`
- **Inspect your own render (always do this before reporting):**
  `sadeem nigma render <project/file/page/frame>` -> prints the PNG path; read that image to verify layout, spacing, and text.
- **Capture a live web page (any URL that Chrome can open):**
  `sadeem nigma capture http://localhost:5173/design/settings --to <project/file/page/frame> --width 1440 --height 900 [--dark] [--full]`
  Freezes the rendered DOM, CSS, fonts, and images into a static frame with zero scripts.
- **Import `.pdf`, `.svg`, `.png` or `.fig`:**
  `sadeem nigma import ./design.pdf --to <project/file>`
  A `.fig` file comes in only in part: frames, text, shapes and images. An instance of a component comes in as an empty box. For a design with components, export SVG or PNG from Figma and import that.
- **Export PNG, PDF, SVG, or HTML:**
  `sadeem nigma export <project/file/page[/frame]> --format png|pdf|svg|html`
- **Focus canvas on your work:**
  `sadeem nigma open <project/file/page/frame>`

## Handling Human Comments

1. Read open comments: `sadeem nigma comments <project/file> --open`
2. Update the frame source (`index.html`, `index.svg`, or re-run `sadeem nigma capture`).
3. Verify visually with `sadeem nigma render <project/file/page/frame>`.
4. Reply cleanly (never edit `comments.jsonl` by hand):
   `sadeem nigma reply <project/file> <thread-id> "Done. Increased card padding to 24px."`

## Frame Rules

- Frames run with `script-src 'none'` (static HTML/CSS/SVG). For interactive app screens, use `sadeem nigma capture <url>`.
- Put shared colors/typography in `tokens.css` and fonts in `fonts/`.
- Use real content (names, numbers, dates), never "Lorem ipsum".
