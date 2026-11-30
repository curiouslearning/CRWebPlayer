/**
 * Data of the service worker's "CachingProgress" message, sent by sw-src.ts and handled by
 * DownloadProgress.ts. Shared so the two sides can't drift apart.
 */
export interface CachingProgressData {
  /** Download progress, 0-100. Only the final message of a download attempt reports 100. */
  progress: number;
  bookName: string;
  /**
   * Final message only: whether every file that exists on the server was saved. Older service workers
   * never send it, so the page treats a missing value as complete (their old behaviour).
   */
  complete?: boolean;
  /** Final message only: files that failed for a transient reason. */
  failedCount?: number;
}
