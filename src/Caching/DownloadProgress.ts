// Page side of book downloads, shared by CR books (App.ts) and GDL books (GdlBookRuntime.ts).
// The download itself runs in the service worker (sw-src.ts) through @curiouslearning/sw,
// which only reports a book as complete once every file it needs is cached and verified.
// This module asks for the download and does what the worker can't: the loading screen,
// the localStorage "downloaded" marker, Firebase download events and the Android bridge.
import { requestDownload, subscribeToDownload } from "@curiouslearning/sw/client";
import { FirebaseAnalyticsManager } from "../Analytics/Firebase/FirebaseManager";
import { appName, appVersion, crUserId } from "../common";
import { BookDownloadPayload } from "./download-payload";

let sessionStartTime: Date = new Date(); // Initialize at module load for both CR and GDL books

const MILESTONE_EVENTS: Record<number, string> = {
  25: "download_25",
  50: "download_50",
  75: "download_75",
};

/**
 * Restart the clock that download events report as ms_since_session_start.
 * Called when a CR book session starts.
 */
export function resetDownloadSessionStart(): void {
  sessionStartTime = new Date();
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
 * Whether opening this book shows the loading screen: only a book that isn't downloaded
 * yet, while online. A downloaded book is checked and repaired in the background.
 */
export function willDownloadInForeground(bookName: string): boolean {
  return navigator.onLine && !isBookDownloaded(bookName);
}

/**
 * Log each milestone once per book, across attempts: a download resumed after an
 * interruption only logs the milestones earlier attempts didn't reach.
 */
function logMilestone(bookName: string, milestone: number): void {
  const alreadyLogged = Number(localStorage.getItem(loggedMilestoneKey(bookName))) || 0;
  const eventName = MILESTONE_EVENTS[milestone];
  if (eventName && milestone > alreadyLogged) {
    localStorage.setItem(loggedMilestoneKey(bookName), String(milestone));
    logDownloadProgressWithPayloadToFirebase(eventName, bookName);
  }
}

function hideLoadingScreen(): void {
  const loadingScreen = document.getElementById("loadingScreen");
  if (loadingScreen) {
    loadingScreen.style.display = "none";
  }
}

/**
 * Ask the service worker to download a book, or, if it's already downloaded, to check it and
 * fetch anything missing or broken. The worker makes no network requests when every file is
 * already cached and verified, so this is cheap to call on every online open. It also repairs
 * books downloaded by older versions, which could store an error response in place of a file.
 *
 * The book is marked as downloaded only when the worker reports it complete. Otherwise the
 * marker stays unset (or as it was) and the next online open tries again.
 * @param onComplete Called after a complete download, e.g. to record what was downloaded.
 */
export function downloadBook(bookName: string, payload: BookDownloadPayload, onComplete?: () => void): void {
  if (!("serviceWorker" in navigator) || !navigator.onLine) {
    return;
  }
  const wasDownloaded = isBookDownloaded(bookName);

  const stop = subscribeToDownload(bookName, {
    milestones: wasDownloaded ? [] : [25, 50, 75],
    onMilestone: (milestone) => logMilestone(bookName, milestone),
    onProgress: ({ percent }) => {
      const progressBar = document.getElementById("progressBar");
      if (progressBar && !wasDownloaded && percent < 100) {
        progressBar.style.width = percent + "%";
      }
    },
    onResult: (result) => {
      stop();
      hideLoadingScreen();
      if (result.complete) {
        if (!wasDownloaded) {
          logDownloadProgressWithPayloadToFirebase("download_completed", bookName);
        }
        localStorage.setItem(bookName, "true");
        localStorage.removeItem(loggedMilestoneKey(bookName));
        onComplete?.();
      } else if (result.replaced) {
        console.warn(`Book "${bookName}" download was replaced by another book's; will retry on next online open`);
      } else {
        console.warn(
          `Book "${bookName}" download incomplete (${result.failedCount} file(s) failed); will retry on next online open`
        );
      }
      readLanguageDataFromCacheAndNotifyAndroidApp(bookName);
    },
  });

  // Not awaited: it waits for an active service worker, which can take a while on a first
  // install (and some Android WebViews never report one). The book loads meanwhile.
  requestDownload({ key: bookName, payload })
    .then((request) => {
      if ("reason" in request) {
        console.warn(`Book "${bookName}" download not requested: ${request.reason}`);
        stop();
        hideLoadingScreen();
      }
    })
    .catch((error) => {
      console.error(`Book "${bookName}" download request failed:`, error);
      stop();
      hideLoadingScreen();
    });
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
