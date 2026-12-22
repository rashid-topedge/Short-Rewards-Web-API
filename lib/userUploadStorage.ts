import { b2ListFiles, b2PublicUrl, getUrlSigner } from "@/lib/b2";
import { directPutTarget } from "@/lib/b2Direct";
import { enqueueB2FileNames } from "@/lib/db";

/**
 * Where community uploads live: the reels bucket, under `community/<userId>/`.
 * The phone PUTs each file to a presigned URL (valid 1 hour, one exact file
 * name), so the bytes never pass through Vercel (4.5 MB body limit).
 */

const FOLDER = "reels" as const;
export const PRESIGNED_URL_TTL_SECONDS = 3600;

/**
 * A one-hour upload link for exactly this file: its type and size are signed in,
 * so the link can't be used to store something else (e.g. a web page served
 * from our CDN) or a bigger file than the one checked.
 */
export async function presignedPut(fileName: string, file: { contentType: string; sizeBytes: number }): Promise<string> {
  return (
    await directPutTarget(FOLDER, fileName, {
      "content-type": file.contentType,
      "content-length": String(file.sizeBytes),
    })
  ).url;
}

/** Size of the stored file in bytes, or null when it isn't there (yet). */
export async function storedSize(fileName: string): Promise<number | null> {
  const files = await b2ListFiles(FOLDER, fileName);
  const hit = files.find((f) => f.fileName === fileName);
  return hit ? hit.size : null;
}

/** The URL stored on the reel (same form as console uploads). */
export async function storedUrl(fileName: string): Promise<string> {
  return b2PublicUrl(FOLDER, fileName);
}

/** Playable links for the admin review page. */
export async function previewUrls(fileNames: (string | null)[]): Promise<Map<string, string>> {
  const names = fileNames.filter((n): n is string => Boolean(n));
  const urls = await Promise.all(names.map((n) => storedUrl(n).catch(() => "")));
  const sign = await getUrlSigner(FOLDER, urls.filter(Boolean));
  const out = new Map<string, string>();
  names.forEach((n, i) => {
    if (urls[i]) out.set(n, sign(urls[i]));
  });
  return out;
}

/** Queues files for deletion (lib/b2Cleanup.ts removes them in the background). */
export async function deleteStoredFiles(fileNames: string[]): Promise<void> {
  if (fileNames.length) await enqueueB2FileNames(FOLDER, fileNames);
}
