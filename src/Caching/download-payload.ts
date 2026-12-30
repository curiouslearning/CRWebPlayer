// The app-defined payload of a book download request, shared by the page
// (src/Caching/DownloadProgress.ts) and the service worker's resolver (sw-src.ts).
// @curiouslearning/sw passes it through unchanged; the download key is the book name,
// which is also the name of the book's cache.

/** A Curious Reader book: the worker lists its files from the parsed book. */
export interface CrBookDownloadPayload {
  type: "cr";
  contentFile: string;
  bookData: any;
}

/** A GDL book: the worker lists its files from the book's content.json. */
export interface GdlBookDownloadPayload {
  type: "gdl";
  basePath: string;
  contentFile: string;
  /**
   * Download content.json and the player's script and stylesheet again even if they are
   * cached. They keep their URLs when the player is updated, and the service worker serves
   * the cached copy first, so without this a downloaded book would keep its old player.
   */
  refresh: boolean;
}

export type BookDownloadPayload = CrBookDownloadPayload | GdlBookDownloadPayload;
