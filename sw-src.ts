/// <reference lib="webworker" />
declare const self: ServiceWorkerGlobalScope & typeof globalThis & {
  __WB_MANIFEST: any;
};

import { precacheAndRoute } from 'workbox-precaching';
import {
  registerUpdateNotifier,
  registerDownloadHandler,
  registerCacheFirstRoute,
  type DownloadPlan,
} from '@curiouslearning/sw/worker';
import type {
  BookDownloadPayload,
  CrBookDownloadPayload,
  GdlBookDownloadPayload,
} from './src/Caching/download-payload';

precacheAndRoute(self.__WB_MANIFEST, {
  ignoreURLParametersMatching: [/^book/, /^cr_user_id/],
  exclude: [/^lang\//],
} as any);

registerUpdateNotifier();

let version = 1.8;

const AUDIO_REGEX = /\.(mp3|wav|ogg|m4a)$/i;
const IMAGE_REGEX = /\.(png|jpe?g|webp|gif|svg|lottie)$/i;
const ASSET_REGEX = /\.(png|jpe?g|webp|gif|svg|mp3|wav|ogg|m4a|lottie)$/i;

// Book downloads (requested by src/Caching/DownloadProgress.ts). The package runs one
// download at a time, verifies every response before storing it, skips files already
// cached and verified, and reports the book complete only when nothing failed.
registerDownloadHandler<BookDownloadPayload>({
  download: {
    batchSize: 5,
    delayBetweenBatchesMs: 100,
    // S3 answers 403 for a file that doesn't exist. A file missing on the server doesn't
    // stop a book from being marked downloaded (unless it's required): the book then
    // behaves offline exactly as it does online.
    missingStatuses: [403, 404, 410],
  },
  resolve: (payload, bookName) =>
    payload.type === "gdl" ? resolveGdlBook(payload, bookName) : resolveCrBook(payload, bookName),
  onResult: (bookName, outcome) => {
    if (outcome.status === "error") {
      console.error(`Book "${bookName}": couldn't list its files`, outcome.error);
      return;
    }
    if (outcome.status !== "done") {
      return;
    }
    const failed = outcome.result.items.filter((item) => item.outcome === "failed");
    const missing = outcome.result.items.filter((item) => item.outcome === "missing");
    if (failed.length > 0) {
      console.warn(`Book "${bookName}" not fully cached: ${failed.length} file(s) failed`, failed);
    }
    if (missing.length > 0) {
      console.warn(`Book "${bookName}" references ${missing.length} file(s) missing on the server`, missing);
    }
  },
});

// Force the new service worker to activate immediately
self.addEventListener("install", (event) => {
  self.skipWaiting();
});

// Serve book files from their cache, and anything else from the network. Unlike a plain
// caches.match(), it never serves a cached error response (which older versions of this
// worker could store in place of an image), and goes to the network for it instead.
// Registered last: Workbox uses the first route that matches, so precached files are
// still served by precacheAndRoute.
registerCacheFirstRoute();

/** List a CR book's files from the book the page parsed. */
function resolveCrBook(payload: CrBookDownloadPayload, bookName: string): DownloadPlan {
  const bookData = payload.bookData;
  const contentBasePath = `/BookContent/${bookName}/content/`;
  const bookAudioAndImageFiles: string[] = [];

  for (let i = 0; i < bookData.pages.length; i++) {
    const page = bookData.pages[i];
    for (let j = 0; j < page.visualElements.length; j++) {
      const visualElement = page.visualElements[j];
      if (visualElement.type === "audio") {
        bookAudioAndImageFiles.push(`${contentBasePath}${visualElement.audioSrc}`);
        for (let k = 0; k < visualElement.audioTimestamps.timestamps.length; k++) {
          bookAudioAndImageFiles.push(
            `${contentBasePath}${visualElement.audioTimestamps.timestamps[k].audioSrc}`
          );
        }
      } else if (
        visualElement.type === "image" &&
        visualElement.imageSource !== "empty_glow_image"
      ) {
        bookAudioAndImageFiles.push(`${contentBasePath}${visualElement.imageSource}`);
      }
    }
  }

  bookAudioAndImageFiles.push(payload.contentFile);

  // content.json isn't refetched: the page built this list from the copy it has, so
  // replacing it with a newer one would leave that version's new files uncached.
  return { cacheName: bookName, urls: bookAudioAndImageFiles, required: [payload.contentFile] };
}

/**
 * Extract filename from a path and map to local GDL book structure.
 * Maps server-absolute paths to local structure: assets/ for images/lottie, audio/ for mp3.
 */
function mapGdlPathToLocal(serverPath: any, basePath: any) {
  if (!serverPath || typeof serverPath !== "string") return null;

  // Extract just the filename (last part after last /)
  const filename = serverPath.split("/").pop();

  // Validate filename - must have a name before the extension
  if (!filename || filename.startsWith(".") || filename.length < 3) return null;

  // Determine directory based on file extension
  if (AUDIO_REGEX.test(filename)) {
    return basePath + "audio/" + filename;
  } else if (IMAGE_REGEX.test(filename)) {
    return basePath + "assets/" + filename;
  }

  return null;
}

/**
 * Recursively walk a JSON object and collect asset-like string values.
 * Specifically handles GDL content.json structure with paths, mp3, lottie files, etc.
 */
function collectAssetsFromJson(node: any, assets: any, basePath: any) {
  if (!node) return;

  // Known fields that contain asset paths in GDL structure
  const assetPathFields = ['path', 'mp3', 'url', 'filename', 'image'];

  // Fields to skip entirely during recursive traversal (display names, error messages, etc.)
  const skipFields = ['name', 'error', 'title', 'description', 'text', 'alt', 'transcription'];

  if (typeof node === "string") {
    if (ASSET_REGEX.test(node)) {
      // Skip invalid filenames (like .lottie without name)
      const filename = node.split("/").pop();
      if (!filename || filename.startsWith(".") || filename.length < 3) {
        return;
      }

      // Handle absolute URLs
      if (node.startsWith("http://") || node.startsWith("https://")) {
        assets.add(node);
      }
      // Handle absolute paths starting with / - map to local structure
      else if (node.startsWith("/")) {
        // Map server-absolute paths to local GDL book structure
        const localPath = mapGdlPathToLocal(node, basePath);
        if (localPath) {
          assets.add(localPath);
        }
        // Don't add fallback - if mapping fails, the path is invalid
      }
      // Handle relative paths
      else {
        assets.add(basePath + node);
      }
    }
    return;
  }

  if (Array.isArray(node)) {
    for (const item of node) {
      collectAssetsFromJson(item, assets, basePath);
    }
    return;
  }

  if (typeof node === "object") {
    // Handle special cases for GDL structure first
    // Credits logos array - these are filenames that need to be resolved
    if (node.logos && Array.isArray(node.logos)) {
      for (const logo of node.logos) {
        if (typeof logo === "string") {
          // Logo filenames might not have extensions, try common image extensions
          // Check if logo already has an extension
          if (!IMAGE_REGEX.test(logo)) {
            assets.add(basePath + "assets/" + logo + ".jpg");
          } else {
            assets.add(basePath + "assets/" + logo);
          }
        }
      }
    }

    // Check for known asset path fields - prefer 'path' over 'url' if both exist
    // Process 'path' first, then other fields, but skip 'url' and 'filename' if 'path' exists
    const hasPath = node.path && typeof node.path === "string" && ASSET_REGEX.test(node.path);

    for (const field of assetPathFields) {
      // Skip 'url' and 'filename' if 'path' exists (to avoid duplicates)
      // 'path' is the most reliable field in GDL structure
      if (hasPath && (field === "url" || field === "filename")) continue;

      if (node[field] && typeof node[field] === "string") {
        const value = node[field];
        if (ASSET_REGEX.test(value)) {
          if (value.startsWith("http://") || value.startsWith("https://")) {
            assets.add(value);
          } else if (value.startsWith("/")) {
            // Map server-absolute paths to local GDL book structure
            const localPath = mapGdlPathToLocal(value, basePath);
            if (localPath) {
              assets.add(localPath);
            }
            // Don't add fallback - if mapping fails, the path is invalid
          } else {
            // Relative paths (bare filenames like "Sad-bee.lottie" or "abc.mp3")
            // Route into the correct subdirectory based on extension
            const localPath = mapGdlPathToLocal(value, basePath);
            if (localPath) {
              assets.add(localPath);
            } else {
              // Non-audio/image relative path - prepend basePath directly
              assets.add(basePath + value);
            }
          }
        }
      }
    }

    // Recursively process all fields EXCEPT the ones we've already processed
    for (const key in node) {
      if (Object.prototype.hasOwnProperty.call(node, key)) {
        // Skip fields we've already processed to avoid duplicates
        if (key === "logos" || assetPathFields.includes(key)) {
          continue;
        }
        // Skip display-only and non-asset fields to avoid false positives
        if (skipFields.includes(key)) {
          continue;
        }
        // Recursively process everything else
        collectAssetsFromJson(node[key], assets, basePath);
      }
    }
  }
}

/**
 * Read a GDL book's content.json. A refresh asks the network first; otherwise the copy
 * cached by an earlier download is used, so checking a downloaded book costs no request.
 * Either way it falls back to the other source. Returns null if neither has it.
 */
async function readGdlContentJson(contentFile: string, bookName: string, refresh: boolean): Promise<any> {
  const fromNetwork = async () => {
    const response = await fetch(contentFile);
    if (!response.ok) {
      throw new Error("HTTP " + response.status);
    }
    return response.json();
  };
  const fromCache = async () => {
    const response = await (await caches.open(bookName)).match(contentFile);
    if (!response || !response.ok) {
      throw new Error("not cached");
    }
    return response.json();
  };
  const [first, second] = refresh ? [fromNetwork, fromCache] : [fromCache, fromNetwork];
  try {
    return await first();
  } catch {
    try {
      return await second();
    } catch (error) {
      console.log("Couldn't read GDL content.json", contentFile, error);
      return null;
    }
  }
}

/** List a GDL book's files from its content.json. */
async function resolveGdlBook(payload: GdlBookDownloadPayload, bookName: string): Promise<DownloadPlan> {
  const { basePath, contentFile, refresh } = payload;

  const assetsSet = new Set<string>();

  // Always cache the core GDL assets
  const playerFiles = [contentFile, basePath + "my-lib-style.css", basePath + "gdlplayer.umd.js"];
  playerFiles.forEach((file) => assetsSet.add(file));

  // Cache the dotlottie WASM needed for Lottie animations to work offline.
  // The gdlplayer loads it from the site root; `npm run update-gdl-player` copies the
  // version that matches the bundled runtime there.
  const lottieWasmUrl = "/dotlottie-player.wasm";
  assetsSet.add(lottieWasmUrl);

  // Cache the Quicksand font expected at the root by gdlplayer.umd.js.
  // The player injects: @font-face { src: url("/Quicksand-Bold.ttf") }
  assetsSet.add("/Quicksand-Bold.ttf");

  const json = await readGdlContentJson(contentFile, bookName, refresh);
  if (json) {
    collectAssetsFromJson(json, assetsSet, basePath);
    console.log("Found " + assetsSet.size + " total assets after parsing content.json");
  }

  // Filter out invalid paths and deduplicate by normalizing to correct structure
  const validAssets = new Set<string>();
  for (const asset of assetsSet) {
    // Skip invalid paths (like .lottie without filename)
    if (asset.endsWith("/.lottie") || asset.endsWith("/.jpg") || asset.endsWith("/.mp3")) {
      continue;
    }

    // Normalize paths - if it's in the wrong location, try to fix it
    // Files should be in assets/ or audio/, not directly in basePath
    if (asset.startsWith(basePath) && !asset.includes("/assets/") && !asset.includes("/audio/")) {
      const filename = asset.split("/").pop();
      if (filename) {
        // Determine correct directory based on extension
        if (AUDIO_REGEX.test(filename)) {
          validAssets.add(basePath + "audio/" + filename);
        } else if (IMAGE_REGEX.test(filename)) {
          validAssets.add(basePath + "assets/" + filename);
        } else {
          // Keep as-is for other files (like content.json, .css, .js)
          validAssets.add(asset);
        }
      }
    } else {
      // Already in correct location or is a core file
      validAssets.add(asset);
    }
  }

  return {
    cacheName: bookName,
    urls: Array.from(validAssets),
    required: [...playerFiles, lottieWasmUrl],
    alwaysRefetch: refresh ? playerFiles : [],
    // Without content.json there's no list of the book's images and audio.
    listIncomplete: !json,
  };
}
