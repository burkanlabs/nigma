---
name: nigma
description: Draw screens, flows and diagrams for the user in Nigma, the design canvas of Sadeem. Use when the user asks for a design, mockup, wireframe, screen, user flow or diagram, or says "draw", "sketch" or "show me how it looks".
---

# Nigma: you draw, the user looks

Nigma is a canvas in the Sadeem app. You write plain files; the user sees them right away, zooms around and leaves comments. There's no build step and no reload.

## Where the files go

```
<project>/nigma/                 the document (one for each project)
  01-mobile-app/                 a page (a folder)
    01-welcome.html              a frame (one file)
    02-home.html
  02-diagrams/
    01-flow.svg
  comments.json                  written by Nigma: read it, add replies
  exports/                       written by Nigma
```

- `<project>` is your working folder (or the root of the repository).
- Pages and frames are sorted by name, so start names with `01-`, `02-`. The page is shown under its name without the number.
- A frame is a single `.html` or `.svg` file. Frames sit in a row, in name order. Keep one flow on one page.

## A frame

```html
<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="nigma" content="390x844">
<title>Home</title>
<style>
  * { box-sizing: border-box; margin: 0; }
  body { width: 390px; height: 844px; overflow: hidden; font-family: Inter, -apple-system, "Segoe UI", Roboto, system-ui, sans-serif; }
</style>
</head>
<body>...</body>
</html>
```

- `<meta name="nigma" content="WIDTHxHEIGHT">` sets the size in pixels. Common sizes: phone `390x844`, tablet `834x1194`, desktop `1440x900`. For a long page, make it taller, for example `1440x2400`.
- `<title>` is the name above the frame.
- To place a frame yourself, add `at`: `content="390x844 at=0,1200"` (x,y of the top left corner). Without it, Nigma lines the frames up in a row.
- An SVG frame takes its size from `width` and `height` (or `viewBox`) and its name from `<title>`.

## Hard rules for a frame

1. **Everything in one file.** Inline `<style>` and inline `<svg>`. No `<script>` (it won't run), no `<link>`, no web fonts, no remote images. An image is an inline SVG, a CSS gradient, or a local file in the `nigma/` folder referenced by a relative path (Nigma inlines it, up to 1 MB).
2. **Fixed size.** Give `body` the frame's width and height. Anything outside is cut off.
3. **Static.** Draw the state you want to show. For a second state, add a second frame (`03-home-empty.html`).
4. **System fonts only:** `Inter, -apple-system, "Segoe UI", Roboto, system-ui, sans-serif`, and `ui-monospace` for code.

## What makes a design look good

- Pick one palette before the first frame: one background, one surface, one ink, one muted ink, one accent. Use the same values in all frames.
- Use a spacing scale (4, 8, 12, 16, 24, 32) and at most 4 text sizes for each frame. Real hierarchy: one clear title, one main action.
- Write real content: real names, amounts, dates. Never "Lorem ipsum".
- Icons: simple inline SVG with `stroke="currentColor"`, or initials in a circle. Do not use emoji as icons.
- Phone frames: a status row at the top, 24 px side margins, touch targets of 44 px or more.
- Charts and diagrams: inline SVG. Rounded boxes, 1.5 px lines, labels of 12 px or more.
- To revise a frame, edit it in place. Add a new file only for a new screen, or for a variant the user should compare side by side.

## Tell the user where to look

After you write or change frames, point the canvas at your work. `path` is the absolute path of a frame, a page folder or the `nigma` folder:

```sh
sadeem pub nigma.open "{\"path\": \"$PWD/nigma/01-mobile-app/02-home.html\"}"
```

Run it on the machine that has the files. Nigma ignores `nigma.open` from any other machine.

Then tell the user in one line what you drew: "Open Nigma: Mobile app, 4 frames."

## Comments

The user puts pins on the canvas. Nigma writes them to `nigma/comments.json`:

```json
{ "comments": [ {
  "id": "c8k2m1xq", "page": "01-mobile-app", "frame": "02-home.html",
  "x": 201, "y": 228, "resolved": false,
  "messages": [ { "from": "user", "text": "Make the card taller", "at": "2026-01-05T10:06:23Z" } ]
} ] }
```

- `x` and `y` are pixels from the top left corner of the frame. With `"frame": null` the comment is on the empty canvas.
- Read the file when the user says they left comments, and when Nigma prompts your session about them.
- For each open comment (`"resolved": false`): change the frame, then add one message to its `messages`: `{ "from": "agent", "text": "Done. The card is 24 px taller.", "at": "<UTC time>" }`. Leave the rest of the file as it is and keep it valid JSON: Nigma won't write to a file it can't parse. Resolving the comment is the user's call.
