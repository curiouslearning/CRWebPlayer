// Page-side handling of the service worker's book download progress, shared by CR books
// (App.ts) and GDL books (GdlBookRuntime.ts). The download itself happens in the service
// worker (sw-src.ts); this module updates the loading screen, marks the book as downloaded,
// logs Firebase download milestones and tells the Android container the cached status.
// It stays on the page side because the service worker has no access to the DOM,
// localStorage or the window.Android bridge.
import { FirebaseAnalyticsManager } from "../Analytics/Firebase/FirebaseManager";
import { appName, appVersion, crUserId } from "../common";
import { CachingProgressData } from "./messages";

let sessionStartTime: Date = new Date(); // Initialize at module load for both CR and GDL books

const MILESTONES: [number, string][] = [
  [25, "download_25"],
  [50, "download_50"],
  [75, "download_75"],
];

/**
 * Restart the clock that download events report as ms_since_session_start.
 * Called when a CR book session starts.
 */
export function resetDownloadSessionStart(): void {
  sessionStartTime = new Date();
}

// Per-book localStorage keys, next to the existing `localStorage[bookName]` "downloaded" flag.

/**
 * Set once a service worker that never stores error responses has checked every file of the
 * book. Books downloaded by older versions don't have it, so they get one background check
 * that replaces any error responses those versions cached.
 */
function verifiedKey(bookName: string): string {
  return bookName + ":verified";
}

/** The highest download milestone (25/50/75) already logged for a book that isn't downloaded yet. */
function loggedMilestoneKey(bookName: string): string {
  return bookName + ":loggedMilestone";
}

/** Whether the book is marked as downloaded (readable offline). */
export function isBookDownloaded(bookName: string): boolean {
  return localStorage.getItem(bookName) !== null;
}

/**
 * Whether to ask the service worker to download this book now: we're online and the book is
 * not fully downloaded yet, or was downloaded by an older version and hasn't been checked since.
 * The service worker skips files it already has, so this only fetches what's missing or broken
 * (plus content.json/js/css).
 */
export function needsDownload(bookName: string): boolean {
  return navigator.onLine && (!isBookDownloaded(bookName) || localStorage.getItem(verifiedKey(bookName)) === null);
}

/**
 * Log the download milestones this progress has reached that haven't been logged yet for the
 * book, across attempts: a resumed download only logs milestones the earlier attempts didn't.
 * A downloaded book being checked or retried in the background logs none.
 */
function logNewMilestones(bookName: string, progressValue: number): void {
  if (isBookDownloaded(bookName)) {
    return;
  }
  const alreadyLogged = Number(localStorage.getItem(loggedMilestoneKey(bookName))) || 0;
  for (const [milestone, eventName] of MILESTONES) {
    if (progressValue >= milestone && alreadyLogged < milestone) {
      localStorage.setItem(loggedMilestoneKey(bookName), String(milestone));
      logDownloadProgressWithPayloadToFirebase(eventName, bookName);
    }
  }
}

/**
 * Handle a "CachingProgress" message from the service worker.
 * @param event The BroadcastChannel message event
 * @param progressValue The download progress, 0-100
 */
export function handleLoadingMessage(event: { data: { data: CachingProgressData } }, progressValue: number): void {
  const data = event.data.data;
  const bookName = data.bookName;

  let progressBar = document.getElementById("progressBar");
  if (progressValue < 100) {
    progressBar!.style.width = progressValue + "%";
  }

  logNewMilestones(bookName, progressValue);

  if (progressValue >= 100) {
    document.getElementById("loadingScreen")!.style.display = "none";
    // Only mark the book as downloaded if the service worker saved every file. Otherwise
    // leave the flag unset so the next online open downloads the book again.
    // Older service workers never send `complete`; keep their behaviour (mark it downloaded).
    if (data.complete !== false) {
      // A background check or retry of an already-downloaded book is not a new completed download.
      if (!isBookDownloaded(bookName)) {
        logDownloadProgressWithPayloadToFirebase("download_completed", bookName);
      }
      localStorage.setItem(bookName, "true");
      localStorage.removeItem(loggedMilestoneKey(bookName));
      if (data.complete === true) {
        // Only a current service worker has checked for cached error responses.
        localStorage.setItem(verifiedKey(bookName), "true");
      }
    } else {
      console.warn(
        `Book "${bookName}" download incomplete (${data.failedCount ?? "unknown"} file(s) failed); will retry on next online open`
      );
    }
    readLanguageDataFromCacheAndNotifyAndroidApp(bookName);
  }
}

/**
 * Log download progress with payload
 * @param eventName Name of the event to log
 * @param bookName Name of the book being downloaded
 */
export function logDownloadProgressWithPayloadToFirebase(eventName: string, bookName: string): void {
  // Ensure sessionStartTime is initialized (fallback if somehow undefined)
  if (!sessionStartTime) {
    sessionStartTime = new Date();
  }
  let timeSpent = new Date().getTime() - sessionStartTime.getTime();
  FirebaseAnalyticsManager.getInstance().logDownloadProgressWithPayload(eventName, {
    app: appName,
    version: appVersion,
    book_name: bookName,
    cr_user_id: crUserId,
    ms_since_session_start: timeSpent,
  });
}

export function readLanguageDataFromCacheAndNotifyAndroidApp(bookName: string) {
  try {
    //@ts-ignore
    if (window.Android) {
      //@ts-ignore
      window.Android.cachedStatus(isBookDownloaded(bookName));
    }
  } catch (error) {
    console.error("Error notifying Android bridge of cached status:", error);
  }
}
