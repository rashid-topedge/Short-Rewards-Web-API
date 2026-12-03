import { addDramaViews, addEpisodeViews, addReelViews } from "@/lib/db";

/**
 * Buffers view counts in memory and writes them in batches, instead of one
 * UPDATE per view. A flush happens when FLUSH_EVERY_MS has passed since the last
 * one or when MAX_PENDING distinct items are waiting, whichever comes first.
 */

const FLUSH_EVERY_MS = 10_000;
const MAX_PENDING = 500;

function createBufferedCounter<K>(label: string, flushBatch: (batch: Map<K, number>) => Promise<void>) {
  let pending = new Map<K, number>();
  let lastFlush = Date.now();
  let flushing: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const flush = async (): Promise<void> => {
    if (flushing) return flushing;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (pending.size === 0) return;

    const batch = pending;
    pending = new Map();
    lastFlush = Date.now();
    flushing = flushBatch(batch)
      .catch((err) => {
        for (const [id, n] of batch) pending.set(id, (pending.get(id) ?? 0) + n);
        console.error(`Failed to flush ${label}:`, err);
      })
      .finally(() => {
        flushing = null;
      });
    return flushing;
  };

  const record = (key: K): void => {
    pending.set(key, (pending.get(key) ?? 0) + 1);
    if (pending.size >= MAX_PENDING) {
      void flush();
    } else if (!timer) {
      timer = setTimeout(() => void flush(), FLUSH_EVERY_MS);
      (timer as { unref?: () => void }).unref?.();
    }
  };

  const flushDue = (): boolean =>
    pending.size > 0 && (pending.size >= MAX_PENDING || Date.now() - lastFlush >= FLUSH_EVERY_MS);

  return { record, flushDue, flush };
}

const reelViews = createBufferedCounter<number>("reel views", addReelViews);
const dramaViews = createBufferedCounter<number>("drama views", addDramaViews);
const episodeViews = createBufferedCounter<string>("episode views", addEpisodeViews);

export const recordReelView = reelViews.record;
export const reelViewsFlushDue = reelViews.flushDue;
export const flushReelViews = reelViews.flush;

export const recordDramaView = dramaViews.record;
export const dramaViewsFlushDue = dramaViews.flushDue;
export const flushDramaViews = dramaViews.flush;

export function recordEpisodeView(dramaId: number, ep: number): void {
  episodeViews.record(`${dramaId}:${ep}`);
}
export const episodeViewsFlushDue = episodeViews.flushDue;
export const flushEpisodeViews = episodeViews.flush;
