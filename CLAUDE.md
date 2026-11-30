# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

The Curious Reader Web Player: a TypeScript/webpack web app that plays back **Curious Reader H5P** interactive books and **Digital Library (GDL)** books, embedded in a native container app (Android/iOS) or opened directly in a browser. There is no backend — content is static JSON + media served from `BookContent/` (CR books) or `interactive-book-static/` (GDL books), and offline caching is handled entirely by a service worker.

## Commands

```bash
webpack                 # Build App.ts + src/** into dist/app.js (production mode by default)
npx workbox injectManifest   # Regenerate sw.js precache manifest from dist/sw.js (built from sw-src.ts) after a build
live-server              # Serve the repo root (emulates a backend for local dev)
npm run dev               # webpack && injectManifest && live-server, in one shot
```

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

Caching is coordinated over a single `BroadcastChannel("cr-message-channel")` shared between `App.ts` (and `GdlBookRuntime.ts` for GDL) and the service worker (`sw-src.ts`, compiled by webpack to `dist/sw.js`, then turned into `sw.js` by `workbox injectManifest`):
- App → SW: `{ command: "Cache", data: { bookData / gdlId, contentFile, basePath... } }` once the SW is `ready`, when `needsDownload()` (`src/Caching/DownloadProgress.ts`) says so. The SW runs one download at a time; a request arriving during one is queued (latest wins), not dropped.
- SW → App: `{ command: "CachingProgress", data: CachingProgressData }` (type in `src/Caching/messages.ts`) as files download; it drives `#progressBar` and the Firebase milestones. App updates are separate: `@curiouslearning/sw`'s `registerUpdateNotifier`/`registerServiceWorkerUpdates` use their own channel and prompt the user via `confirm()` to reload.
- The SW never stores an error response (`!response.ok`). Progress messages are capped at 99; the final 100% message is sent once every file was attempted, with `complete` and `failedCount`.
- `complete: true` means every file that exists on the server was saved: files missing on the server (HTTP 403/404/410, `PERMANENTLY_MISSING_STATUSES`; S3 answers 403 for missing keys) don't block it, except the `required` files (`content.json`; for GDL also the player `.js`/`.css` and the Lottie WASM). It is false when any file failed for a transient reason (network, 5xx; this includes the Lottie WASM on cdn.jsdelivr.net, so a network that blocks jsDelivr keeps GDL books from completing), or when a GDL book's `content.json` couldn't be fetched to build the file list.
- localStorage, per book (all written in `DownloadProgress.ts`): `<bookName>` = downloaded flag, set unless `complete === false` (older SWs never send `complete`, so they keep the old behaviour). `<bookName>:verified` once a current SW reported `complete: true`. `<bookName>:loggedMilestone` = highest of 25/50/75 logged for a not-yet-downloaded book. `needsDownload()` is true when online and the book is not downloaded or isn't verified; a downloaded book is re-requested in the background (no loading screen).
- A retry resumes: files already cached with an OK response are skipped, except a GDL book's `content.json` and player `.js`/`.css`, which are always downloaded again (`alwaysRefetch` in `sw-src.ts`). A CR book's `content.json` is not: the page builds the CR file list from the cached copy, so replacing it would leave a newer version's files uncached. Firebase milestones are logged once per book across attempts, never for a downloaded book; `download_completed` only when the book becomes downloaded.
- Older SW versions stored error responses. The SW `fetch` handler never serves a cached error response (it goes to the network instead), and the one-time background check of books without a `:verified` key re-downloads those entries.
- After every final message, if running inside the Android container (`window.Android` bridge present), `window.Android.cachedStatus(<downloaded flag>)` is called.

### Other notable pieces

- `src/common/global-properties.ts` reads `cr_user_id`, `source`, `campaign_id` query params once at module load — these feed every Firebase event.
- `src/Analytics/Firebase/FirebaseManager.ts` is a singleton (`FirebaseAnalyticsManager.getInstance()`) wrapping `firebase/analytics`; failures are caught and logged, never thrown.
- Several `book.bookName.includes("...")` special-case branches exist in `PlayBackEngine.ts` (text/image positioning) to work around layout issues in specific partner books, marked `TODO: remove after partner fixes` — don't generalize these, they're intentionally narrow patches.
- `tsconfig.json`'s `include` only lists `Models`, `Parser`, `src/PlayBackEngine` (not `src/Books`, `src/Analytics`, `src/common`) — this looks stale/inconsistent but webpack's `ts-loader` compiles per-file from the `App.ts` entry graph regardless, so it hasn't broken the build. Be aware `tsc --noEmit -p .` is not a reliable signal for this repo.
