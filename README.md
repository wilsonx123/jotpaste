# Jotpaste

A private paste board that lives entirely in your browser. Paste or drop text, images, audio, video and any other file, arrange the cards on a canvas, and copy anything back with one click. **Nothing is uploaded — all data stays in your browser's local storage (IndexedDB).**

[繁體中文說明](./README.zh-TW.md)

![Jotpaste board with text, link and image cards](./docs/screenshot.png)

## Features

- **Paste anything** — `Ctrl/⌘ + V` text, images and files, or drag files onto the canvas.
- **Quick notes** — double-click an empty spot on the canvas to type a new text box right there (`Enter` saves, `Esc` cancels).
- **One-click copy** — copy text or a file straight back to the system clipboard.
- **Canvas layout** — drag cards by their header to arrange them; the position is saved.
- **New tabs (boards)** — create as many independent boards as you like. Double-click a tab to rename it.
- **Open in a new tab** — view any item in a standalone viewer that keeps working even after the original tab is closed. Text notes download as `.txt`; a note that is a bare URL also gets an **Open link** button.
- **Link previews** — a note containing a single URL shows a real preview card with the site's title, description and Open Graph image. The fetch happens server-side through the included Cloudflare endpoint (`/api/preview`), so CORS is not a problem and no third-party preview service is used. On plain static hosting the preview falls back to the URL-derived card.
- **Local only** — no account, no server, no analytics. Data never leaves the device.
- **Offline ready** — a small service worker caches the app shell, so Jotpaste opens without a connection; data stays in IndexedDB.
- **Multi-tab sync** — changes in one tab appear in the others automatically via BroadcastChannel.
- **Remove** — delete a single card (with Undo), or clear the whole board at once (also undoable).
- **Export / Import** — download all boards or just the current one as a JSON backup (streamed to disk where supported), then restore with **Merge** or **Replace all**. Malformed entries in a backup are skipped safely.
- **Light / dark theme** with a toggle; follows your system preference on first visit.
- **Responsive** layout that works on desktop and mobile.

## How your data is stored

- Boards and items are saved in **IndexedDB** under the database `jotpaste`.
- The active board and theme preference are saved in `localStorage`.
- Files are stored as `Blob` values; exports encode them as data URLs inside the JSON file.
- Clearing site data in your browser deletes everything. Export a backup first if you need to keep it.
- Blob URLs used for previews exist only in memory and are revoked when items are removed or the page closes.
- Very large files make the JSON backup about 33% bigger (base64) and the whole backup is built in memory. Keep originals elsewhere for very large files.

> The app interface is in English; Traditional Chinese documentation is available in [README.zh-TW.md](./README.zh-TW.md).

## Quick start (local)

No build step or dependencies are required to run the app itself. Serve `public/` over HTTP (IndexedDB and the Clipboard API need a secure context — `localhost` counts):

```bash
# Python
cd public && python -m http.server 8080
# then open http://localhost:8080
```

Or with Node:

```bash
npx serve public
```

## Usage

| Action | How |
| --- | --- |
| Add text / file | Press `Ctrl/⌘ + V`, click **Paste**, or drop files on the canvas |
| Add a typed note | Double-click an empty part of the canvas, type, then `Enter` (`Esc` cancels) |
| Copy an item | Click the copy icon on the card |
| Open an item | Click the external-link icon on the card |
| Download an item | Click the download icon on the card |
| Move a card | Drag it by its header, or focus the header and use the arrow keys (Shift = bigger step) |
| Expand long text | Click the text body |
| Edit a text note | Click the pencil icon on the card, or double-click its text (`Enter` saves, `Esc` cancels) |
| Rename a board | Double-click the tab name, press `F2`, or click the pencil button |
| Delete one item | Click the trash icon (Undo appears in the toast) |
| Delete everything on a board | Click **Clear** (Undo appears in the toast) |
| Backup | Click **Export**, then choose all boards or the current one |
| Restore | Click **Import** and choose a `.json` backup |

## Deployment

The app is static, so it can be deployed to either Cloudflare product.

Both Cloudflare options include the `/api/preview` endpoint automatically (`functions/api/preview.js` for Pages, `src/worker.js` for Workers). It fetches Open Graph metadata from the linked site, caches the result for one hour, caps the response at 256 KB and blocks private/local addresses. Nothing is stored about the link on the server.

**Dashboard**

1. Connect your repository in **Workers & Pages → Create → Pages → Connect to Git**.
2. Build settings: **Framework preset = None**, **Build command = (leave empty)**, **Build output directory = `public`**.
3. Deploy. Every push creates a new deployment.

**CLI**

```bash
npm install          # installs wrangler locally
npm run pages:deploy # wrangler pages deploy public
```

For a local preview of the Pages build: `npm run pages:dev`.

### Option B — Cloudflare Workers (static assets)

`wrangler.toml` already points the `ASSETS` binding at `./public`, and `src/worker.js` forwards requests to it.

```bash
npm install
npm run dev     # wrangler dev
npm run deploy  # wrangler deploy
```

You can also deploy assets-only by removing `main = "src/worker.js"` from `wrangler.toml` — Wrangler will serve `./public` directly.

## Browser support

Uses IndexedDB, the Async Clipboard API and `ClipboardItem`, with a service worker for offline access. Works in current Chrome, Edge, Firefox and Safari over HTTPS or `localhost`. Clipboard writing of non-text files may be restricted by some browsers — use **Download** in that case. Popups must be allowed for **Open in a new tab**. The save-to-disk export uses the File System Access API in Chromium browsers and falls back to a normal download everywhere else.

## Project structure

```
Jotpaste/
├── public/
│   ├── index.html      UI shell + SVG icon sprite
│   ├── styles.css      theme tokens, layout, cards, modal, toasts
│   ├── app.js          IndexedDB, paste/drop, canvas, viewer, export/import
│   ├── sw.js           offline app-shell cache
│   ├── manifest.webmanifest
│   └── favicon.svg
├── functions/api/preview.js   Pages Function for link previews
├── src/worker.js              Workers entry point + preview route
├── src/link-preview.js        shared server-side metadata parser
├── docs/screenshot.png README preview image
├── wrangler.toml       Cloudflare Workers config
├── package.json        convenience scripts
├── README.md           this file
└── README.zh-TW.md     Traditional Chinese version
```

## License

MIT — use it however you like.
