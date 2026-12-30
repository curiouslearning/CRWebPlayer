# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

The Curious Reader Web Player: a TypeScript/webpack web app that plays back **Curious Reader H5P** interactive books and **Digital Library (GDL)** books, embedded in a native container app (Android/iOS) or opened directly in a browser. There is no backend — content is static JSON + media served from `BookContent/` (CR books) or `interactive-book-static/` (GDL books), and offline caching is handled entirely by a service worker.

## Commands

```bash
webpack                 # Build App.ts + src/** into dist/app.js (production mode by default)
npx workbox injectManifest   # Regenerate sw.js precache manifest from sw-src.js after a build
live-server              # Serve the repo root (emulates a backend for local dev)
npm run dev               # webpack && injectManifest && live-server, in one shot
npm run update-gdl-player # Rebuild the GDL player in ../interactive-book-builder and replace every interactive-book-static/<book>/ copy
```

The GDL player bundles (`gdlplayer.umd.js`, `my-lib-style.css`) are vendored, one copy per book — update them only with `npm run update-gdl-player`, never by hand, so every book stays on the same player. It re-applies this repo's local bundle patches and records the installed version in `interactive-book-static/gdl-player-version.json`. Treat any warning it prints as a blocker.

There is no test suite, linter, or `npm run build`/`npm start` script defined in `package.json` — use the raw commands above. `npx tsc --noEmit` currently fails on unrelated `lib.dom`/`lib.webworker` duplicate-definition errors from `tsconfig.json`'s `"lib": ["es7", "dom", "webworker"]`; use `webpack` (which runs `ts-loader` per compiled file) as the real correctness check instead.

**Build artifacts are committed.** `dist/app.js` and `sw.js` are checked into git (not gitignored) and must be rebuilt and included in the same commit as any `src/`/`App.ts` change — CI does not build anything, see below.

## Deployment

CircleCI (`.circleci/config.yml`) does **not** run a build or tests. It syncs the entire repo tree straight to S3 (excluding `.git*`) whenever `develop`, `main`, or `Partner` is updated:
- `develop` → `s3://curious-reader-books-development`
- `main` → `s3://curious-reader-books-production`
- `Partner` → `s3://partners-content-development` (see `PARTNER_CONTENT_GUIDELINES.md` for the partner-content workflow, which is a separate track from core app development)

This is why the built `dist/app.js`/`sw.js` must already be correct in the commit — there's no build step downstream.

## Architecture

### Entry flow

`App.ts` reads `?book=` from the URL (defaults to `LetsFlyLevel2En`) and picks a loader via `createBookLoader()` in `src/Books/BookLoader.ts`:
- Names starting with `gdl-` → `GdlBookLoader` → `src/Books/GdlBookRuntime.ts`, which dynamically injects a `gdl-player` web component (CSS/UMD JS loaded from `interactive-book-static/<id>/`) rather than using the internal renderer.
- Everything else → `CrBookLoader`, which constructs an `App` pointed at `BookContent/<bookName>/content/content.json` (+ `images/`, `audios/`) and drives it through `ContentParser` → `PlayBackEngine`.

### CR book pipeline (`src/Parser/ContentParser.ts` → `src/PlayBackEngine/PlayBackEngine.ts`)

1. `ContentParser.parseBook()` fetches `content.json`, detects book type from its shape (`presentation` key = CuriousReader, `chapters` key = GDL), and walks each slide/page's element list into typed models (`src/Models/*.ts`): `TextElement`, `ImageElement`, `AudioElement` (which nests `AudioTimestamps` → `WordTimestampElement[]`, one entry per word with `startTimestamp`/`endTimestamp`/`domID`/`audioSrc`, parsed from the H5P `timeStampForEachText` field).
2. `PlayBackEngine.initializeBook()` builds the whole book as Splide (`@splidejs/splide`) slides up front — one `<li class="splide__slide">` per page, with absolutely-positioned text/image/audio divs sized as `%` of the slide (positions/sizes come straight from the H5P layout data). Each spoken word becomes its own `<div id="{audioDomID}_word_{i}" class="cr-clickable-word">` so it can be targeted individually for highlighting/clicking.
3. Page audio playback and the karaoke-style word highlighting (matching `audioElementDom.currentTime` against each word's timestamp window on a 60ms interval) live in `playPageAudio`/`stopPageAudio`/`resolveCurrentWordIndex` in `PlayBackEngine.ts` — this is the most actively-iterated part of the codebase (see `docs/word-highlight-stuck-state-fix.md` for a recent bug writeup covering how overlapping timestamp windows could leave a word's highlight stuck). Manual word-click playback and connected "glow image" highlighting (illustrations tied to specific words via a `img{audioDomID}_{wordIndex}` CSS class) go through the separate `handleInteractiveWordClick` / `enableConnectedGraphicHighlighting` path, which is timeout-driven (600ms) rather than tied to the audio-time interval.
4. Page navigation is driven by Splide's `move`/`moved`/`drag`/`dragged` events, which call `stopPageAudio`/`playPageAudio` on the outgoing/incoming page respectively.

### Offline caching contract

Book downloads use the download protocol from `@curiouslearning/sw` 1.1+ (`/worker` and `/client` subpaths), on the package's default channel:
- Page → SW: `downloadBook()` in `src/Caching/DownloadProgress.ts` (called from `App.ts` for CR books and `GdlBookRuntime.ts` for GDL books) sends `requestDownload({ key: bookName, payload })` on every online open. The payload type is in `src/Caching/download-payload.ts`. A book not downloaded yet shows the loading screen; a downloaded one is checked in the background, which costs no network requests when every file is already cached.
- SW: `registerDownloadHandler` in `sw-src.ts` calls `resolveCrBook`/`resolveGdlBook` to list the book's files, then downloads them into a cache named after the book. It verifies every response before storing it, skips files already cached and verified, runs one download at a time, and treats 403/404/410 as missing on the server (not blocking completion unless the file is `required`). `registerCacheFirstRoute` serves book files from Cache Storage and never serves a cached error response.
- SW → Page: progress drives `#progressBar` and the Firebase milestones (25/50/75, each logged once per book across attempts). The result hides the loading screen; only a `complete` result writes the book name to `localStorage` (plus `download_completed` on a first download). `window.Android.cachedStatus(...)` is called after every result.
- GDL books record the player they were downloaded with in `localStorage["<book>:gdlPlayer"]` (from `interactive-book-static/gdl-player-version.json`). When the vendored player changes, the next online open re-downloads `content.json`, `gdlplayer.umd.js` and `my-lib-style.css`, since cache-first would otherwise keep the old player.
- The update prompt uses the package's `registerUpdateNotifier`/`registerServiceWorkerUpdates` on its own channel.

### Other notable pieces

- `src/common/global-properties.ts` reads `cr_user_id`, `source`, `campaign_id` query params once at module load — these feed every Firebase event.
- `src/Analytics/Firebase/FirebaseManager.ts` is a singleton (`FirebaseAnalyticsManager.getInstance()`) wrapping `firebase/analytics`; failures are caught and logged, never thrown.
- Several `book.bookName.includes("...")` special-case branches exist in `PlayBackEngine.ts` (text/image positioning) to work around layout issues in specific partner books, marked `TODO: remove after partner fixes` — don't generalize these, they're intentionally narrow patches.
- `tsconfig.json`'s `include` only lists `Models`, `Parser`, `src/PlayBackEngine` (not `src/Books`, `src/Analytics`, `src/common`) — this looks stale/inconsistent but webpack's `ts-loader` compiles per-file from the `App.ts` entry graph regardless, so it hasn't broken the build. Be aware `tsc --noEmit -p .` is not a reliable signal for this repo.
