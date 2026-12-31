# AruReader

A calm, local-first ebook reader for Windows, macOS, Linux and the web.
No account, no server — your library lives on your device.

## Highlights

- **Formats:** EPUB, MOBI, AZW3/KF8, FB2, PDF, CBZ/CBR comics, DOCX, TXT, Markdown, HTML, RTF
- **Reader:** reflowable text with full typography control (fonts, spacing, margins, themes),
  true-page PDF rendering (page-flip, spread, or continuous scroll), pinch / Ctrl+wheel /
  tap / swipe / keyboard page turns, read-aloud TTS, reading ruler, auto-scroll
- **PDF done right:** fast metadata-first opening, lazy parallel text extraction for search,
  rendered-page cache with next-page prefetch
- **Library:** covers (including PDF title pages), ratings, tags, series, custom shelves,
  smart shelves (Almost finished, Gone stale, New arrivals, Big reads), trash with restore,
  filename-title cleanup, SHA-256 duplicate detection
- **Knowledge:** highlights & notes with per-book Markdown/CSV export, bookmarks,
  full-text search (chapter or whole book), reading pace learning with time estimates
- **Stats:** reading time, streaks, daily minutes/pages goals, 12-week heatmap
- **Discover:** curated free-book sources plus in-app OPDS browsing with background
  downloads (queue, progress, retry)
- **Private by design:** optional PIN lock for favourite books (with recovery word),
  encrypted-at-rest is not claimed — the lock is a local shelf lock
- **Sync when you want it:** WebDAV progress sync and full backup export/import

## Install

### Desktop app (Windows / macOS / Linux)

Download the installer for your system from the [Releases](../../releases) page and run it.
Windows: pick the `.msi` or `-setup.exe`; macOS (Apple Silicon): the `.dmg`; Linux: `.deb` or
`.AppImage`. Installers are unsigned, so SmartScreen may show "Windows protected your PC" —
click **More info → Run anyway**.

Prefer building it yourself? Prerequisites: Node.js 20+, Rust (https://rustup.rs), and the
Microsoft C++ Build Tools ("Desktop development with C++") on Windows; Xcode Command Line
Tools on macOS; `libwebkit2gtk-4.1-dev` etc. on Linux.

```powershell
npm install
npm run tauri build   # installers land in src-tauri/target/release/bundle/
npm run tauri dev     # or just run it in dev mode
```

The included GitHub Actions workflow (`.github/workflows/release.yml`) builds all installers
automatically: push a tag like `v1.0.0` or run it manually from the Actions tab.

### Web / PWA

Hosted builds run anywhere — see the deployment URL for this project, or deploy your own:
import this repo in [Vercel](https://vercel.com/new) (Vite settings are pre-filled by
`vercel.json`: `npm run build`, output `dist`). Chrome/Edge can install it as a PWA app.
The hosted build includes an OPDS feed proxy (`api/opds-proxy.ts`) so catalog browsing works
even where catalogs block browser requests; book downloads go directly to the catalog.

```powershell
npm install
npm run build
npx serve dist        # or any static server
```

## Data & privacy

Everything is stored locally (IndexedDB + local storage on web; the app's data folder on
desktop). There is no account and nothing leaves the device unless you explicitly use
OPDS downloads, WebDAV sync, or online metadata lookup. Note that the desktop app, the
hosted site, and `localhost` dev each keep **separate** libraries — move between them with
**Settings → Backup → Export / Import** (book files must be re-added; progress, settings,
covers and notes carry over).

## Develop

```powershell
npm install
npm run dev           # web dev server (http://localhost:1420)
npm run tauri dev     # desktop app in dev mode
npm run build         # type-check + production web build into dist/
```

Stack: Tauri v2 (Rust/WebView2) shell, React 19 + TypeScript + Vite frontend in `src/`,
pdf.js for PDF rendering, IndexedDB for local storage.
