#!/usr/bin/env node
// Updates the vendored GDL player in every interactive-book-static/<book>/ folder.
//
// The player (gdlplayer.umd.js + my-lib-style.css) is built by the interactive-book-builder
// repo, which wraps @curiouslearning/gdl-player-core. CI here does no build (it syncs the
// repo tree to S3), so the built files are committed — one copy per book. This script
// rebuilds the player and replaces every copy in one go, so the books can't drift onto
// different player versions.
//
// Usage:
//   npm run update-gdl-player                          # build ../interactive-book-builder, then copy
//   npm run update-gdl-player -- --builder <path>      # builder repo somewhere else
//   npm run update-gdl-player -- --skip-build          # reuse the builder's existing dist/
//   npm run update-gdl-player -- --dry-run             # build and check, but write nothing here
//
// After running: rebuild (npm run dev / webpack + injectManifest), test a GDL book online and
// offline, and commit the changed bundles together.

import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const STATIC_FOLDER = "interactive-book-static";
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name, fallback) => {
  const i = args.indexOf(name);
  return i === -1 ? fallback : args[i + 1];
};

const builderRoot = resolve(repoRoot, option("--builder", "../interactive-book-builder"));
const skipBuild = flag("--skip-build");
const dryRun = flag("--dry-run");

const warnings = [];
const warn = (message) => {
  warnings.push(message);
  console.warn(`⚠️  ${message}`);
};
const fail = (message) => {
  console.error(`✖ ${message}`);
  process.exit(1);
};

// --- 1. Build the player in the builder repo ---------------------------------------------

if (!existsSync(join(builderRoot, "package.json"))) {
  fail(`interactive-book-builder not found at ${builderRoot}. Pass --builder <path>.`);
}
if (!existsSync(join(builderRoot, "node_modules"))) {
  fail(`${builderRoot} has no node_modules. Run \`npm ci\` there first.`);
}

// The script builds whatever the builder has checked out. A feature branch or uncommitted
// changes would ship unreleased player code to every book here, so say so up front.
const git = (gitArgs) => {
  try {
    return execFileSync("git", gitArgs, { cwd: builderRoot, stdio: ["ignore", "pipe", "ignore"] })
      .toString()
      .trim();
  } catch {
    return null;
  }
};
const builderBranch = git(["branch", "--show-current"]);
if (builderBranch !== null && !["develop", "main"].includes(builderBranch)) {
  warn(`interactive-book-builder is on branch "${builderBranch || "(detached)"}", not develop or main.`);
}
if (git(["status", "--porcelain", "--untracked-files=no"])) {
  warn("interactive-book-builder has uncommitted changes; they'll be in the bundle.");
}

if (!skipBuild) {
  console.log(`Building the player in ${builderRoot} ...`);
  // VITE_STATIC_FOLDER is baked into the bundle at build time; the player must look for
  // book content under /interactive-book-static/, where this repo serves it. BOOKID is
  // cleared so the build only produces the player, not a book's content.
  const env = { ...process.env, VITE_STATIC_FOLDER: STATIC_FOLDER };
  delete env.BOOKID;
  execFileSync("npm", ["run", "build"], { cwd: builderRoot, env, stdio: "inherit" });
}

const dist = join(builderRoot, "dist");
const builtJsPath = join(dist, "gdlplayer.umd.js");
if (!existsSync(builtJsPath)) fail(`${builtJsPath} not found. Did the build run?`);

// Current builds inline the player's styles into gdlplayer.umd.js and emit no CSS file.
// GdlBookRuntime.ts still loads <book>/my-lib-style.css and sw-src.ts treats it as required,
// so when the build has none, the existing my-lib-style.css files are left as they are.
// If a build does emit one, the Vite manifest says where (dist/ isn't emptied between builds,
// so searching the folder could pick up a stale file).
const manifestPath = join(dist, ".vite", "manifest.json");
if (!existsSync(manifestPath)) fail(`${manifestPath} not found. Did the build run?`);
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const cssFiles = Object.values(manifest).flatMap((entry) => [
  ...(entry.css ?? []),
  ...(entry.file?.endsWith(".css") ? [entry.file] : []),
]);
const cssRelPath = [...new Set(cssFiles)].find((file) => file.endsWith("my-lib-style.css"));

let js = readFileSync(builtJsPath, "utf8");
let css = cssRelPath ? readFileSync(join(dist, cssRelPath), "utf8") : null;
if (!cssRelPath) {
  console.log("The build has no separate CSS file (styles are inside the bundle); keeping each book's my-lib-style.css.");
}

if (!js.includes(STATIC_FOLDER)) {
  warn(
    `The built bundle doesn't mention "${STATIC_FOLDER}". It may have been built with another ` +
      `VITE_STATIC_FOLDER (e.g. by --skip-build on an older dist/) and won't find book content here.`
  );
}

// --- 2. Re-apply this repo's local patches -----------------------------------------------
//
// Fixes that exist only here, not in gdl-player-core. Each one should move upstream; when it
// does, its pattern stops matching and this reports "already applied or no longer needed".

// a40e72ba: the .player container used position:relative + height:100vh/dvh, so it rendered
// inside the host body's default 8px margin and the page scrolled on short viewports.
// position:fixed + inset:0 sizes it against the viewport regardless of the host page.
const PLAYER_RULE = /(^|[}\s])\.player\{([^}]*)\}/g;
function patchPlayerOverflow(source) {
  let patched = 0;
  const result = source.replace(PLAYER_RULE, (match, before, body) => {
    if (!/position:relative/.test(body) || !/height:100d?vh/.test(body)) return match;
    patched += 1;
    const declarations = body
      .split(";")
      .filter((d) => d && !/^(position:relative|height:100d?vh|width:100%)$/.test(d));
    return `${before}.player{${["position:fixed", "inset:0", ...declarations].join(";")}}`;
  });
  return { result, patched };
}

const jsPatch = patchPlayerOverflow(js);
js = jsPatch.result;
let overflowPatched = jsPatch.patched;
if (css !== null) {
  const cssPatch = patchPlayerOverflow(css);
  css = cssPatch.result;
  overflowPatched += cssPatch.patched;
}
if (overflowPatched > 0) {
  console.log(`Applied the .player overflow fix (a40e72ba) in ${overflowPatched} place(s).`);
} else if (/\.player\{[^}]*position:fixed/.test(js + (css ?? ""))) {
  console.log("The .player overflow fix is already in the build (upstream); nothing to patch.");
} else {
  warn(
    "Couldn't find the .player rule to apply the overflow fix (a40e72ba). Check that GDL books " +
      "don't scroll on short viewports, and update patchPlayerOverflow if the CSS changed shape."
  );
}

// --- 3. Copy into every book folder --------------------------------------------------------

const staticRoot = join(repoRoot, STATIC_FOLDER);
const books = readdirSync(staticRoot, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(join(staticRoot, entry.name, "content.json")))
  .map((entry) => entry.name)
  .sort();
if (books.length === 0) fail(`No book folders (with a content.json) found in ${staticRoot}.`);

if (!dryRun) {
  for (const book of books) {
    writeFileSync(join(staticRoot, book, "gdlplayer.umd.js"), js);
    if (css !== null) writeFileSync(join(staticRoot, book, "my-lib-style.css"), css);
  }
}
console.log(`${dryRun ? "Would update" : "Updated"} the player in ${books.length} books: ${books.join(", ")}`);

// --- 4. Self-hosted Lottie engine ----------------------------------------------------------
//
// Newer players load the Lottie WebAssembly engine from /dotlottie-player.wasm (same origin,
// so it works offline) instead of cdn.jsdelivr.net. The builder's prebuild step copies the
// version that matches the bundled runtime into its public/.

const usesLocalWasm = js.includes('"/dotlottie-player.wasm"');
const builtWasmPath = join(builderRoot, "public", "dotlottie-player.wasm");
if (usesLocalWasm) {
  if (!existsSync(builtWasmPath)) {
    fail(`The player loads /dotlottie-player.wasm but ${builtWasmPath} doesn't exist.`);
  }
  if (!dryRun) copyFileSync(builtWasmPath, join(repoRoot, "dotlottie-player.wasm"));
  console.log(`${dryRun ? "Would copy" : "Copied"} dotlottie-player.wasm to the repo root.`);

  const swSource = readFileSync(join(repoRoot, "sw-src.ts"), "utf8");
  if (/cdn\.jsdelivr\.net\/npm\/@lottiefiles\/dotlottie-web@[^\n]*dotlottie-player\.wasm/.test(swSource)) {
    warn(
      "sw-src.ts still downloads the Lottie engine from cdn.jsdelivr.net for offline use, but the " +
        "player now loads /dotlottie-player.wasm. Change the Lottie WASM URL in cacheGdlBookAssets to " +
        '"/dotlottie-player.wasm", or animations won\'t play offline.'
    );
  }
}

// --- 5. Record what was installed ----------------------------------------------------------

const corePackagePath = join(builderRoot, "node_modules/@curiouslearning/gdl-player-core/package.json");
const coreVersion = existsSync(corePackagePath)
  ? JSON.parse(readFileSync(corePackagePath, "utf8")).version
  : "unknown";
const builderCommit = git(["rev-parse", "--short", "HEAD"]) ?? "unknown";
const versionInfo = { gdlPlayerCore: coreVersion, builderCommit, updated: new Date().toISOString().slice(0, 10) };
if (!dryRun) {
  writeFileSync(join(staticRoot, "gdl-player-version.json"), JSON.stringify(versionInfo, null, 2) + "\n");
}
console.log(
  `Player: gdl-player-core ${coreVersion}, interactive-book-builder ${builderCommit}` +
    (dryRun ? " (dry run: nothing written)" : ` (recorded in ${STATIC_FOLDER}/gdl-player-version.json)`)
);

if (warnings.length > 0) {
  console.warn(`\n${warnings.length} warning(s) above need checking before you commit.`);
}
