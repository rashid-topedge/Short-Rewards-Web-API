/**
 * Reads an MP4/MOV video's length from a (signed) URL without downloading it:
 * walks the top-level boxes with small HTTP range requests until it finds
 * `moov`, then reads the movie header (`mvhd`). Usually 2–4 requests of a few
 * KB, wherever `moov` is (start or end of the file). Works on Vercel, where
 * ffprobe isn't installed.
 *
 * Returns whole seconds, or null when the file isn't a readable MP4 (WebM,
 * fragmented MP4 with no duration, the server ignores ranges, network error).
 */

const MAX_BOXES = 64;
const MOOV_HEAD_BYTES = 8192;

async function readRange(url: string, start: number, length: number, signal: AbortSignal): Promise<Uint8Array | null> {
  const res = await fetch(url, { headers: { Range: `bytes=${start}-${start + length - 1}` }, signal });
  // A 200 would stream the whole file; only accept a real partial response.
  if (res.status !== 206) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  return new Uint8Array(await res.arrayBuffer());
}

function boxType(buf: Uint8Array, at: number): string {
  return String.fromCharCode(buf[at], buf[at + 1], buf[at + 2], buf[at + 3]);
}

/** Box size and header length at `at` in `buf` (null when cut off or invalid). */
function boxHeader(buf: Uint8Array, at: number): { size: number; header: number; type: string } | null {
  if (at + 8 > buf.length) return null;
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let size = dv.getUint32(at);
  let header = 8;
  if (size === 1) {
    if (at + 16 > buf.length) return null;
    size = Number(dv.getBigUint64(at + 8));
    header = 16;
  }
  return { size, header, type: boxType(buf, at + 4) };
}

/** Duration in seconds from an `mvhd` payload (after its 8-byte box header). */
function mvhdSeconds(buf: Uint8Array, payload: number): number | null {
  const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const version = buf[payload];
  let timescale: number;
  let duration: number;
  if (version === 1) {
    if (payload + 32 > buf.length) return null;
    timescale = dv.getUint32(payload + 20);
    duration = Number(dv.getBigUint64(payload + 24));
  } else {
    if (payload + 20 > buf.length) return null;
    timescale = dv.getUint32(payload + 12);
    duration = dv.getUint32(payload + 16);
  }
  if (!timescale || !duration || duration === 0xffffffff) return null;
  return duration / timescale;
}

export async function getMp4DurationFromUrl(url: string, timeoutMs = 15_000): Promise<number | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let pos = 0;
    for (let i = 0; i < MAX_BOXES; i++) {
      const head = await readRange(url, pos, 16, controller.signal);
      if (!head || head.length < 8) return null;
      const box = boxHeader(head, 0);
      if (!box) return null;
      if (box.type === "moov") {
        const want = box.size > box.header ? Math.min(box.size - box.header, MOOV_HEAD_BYTES) : MOOV_HEAD_BYTES;
        const moov = await readRange(url, pos + box.header, want, controller.signal);
        if (!moov) return null;
        for (let at = 0; at + 8 <= moov.length; ) {
          const child = boxHeader(moov, at);
          if (!child || child.size < child.header) return null;
          if (child.type === "mvhd") {
            const seconds = mvhdSeconds(moov, at + child.header);
            return seconds && seconds > 0 ? Math.round(seconds) : null;
          }
          at += child.size;
        }
        return null;
      }
      // size 0 = runs to the end of the file, so there's nothing after it.
      if (box.size === 0 || box.size < box.header) return null;
      pos += box.size;
    }
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
