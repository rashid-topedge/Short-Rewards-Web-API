/**
 * Media links (pure helpers, no database or network).
 *
 * The database holds the file's real Backblaze link:
 *   https://f005.backblazeb2.com/file/<bucket>/<file name>
 * The pull zone (CDN) is only put in when a link is sent out, so changing it on
 * Settings changes every link at once. Rows saved before this may still hold a
 * pull zone link; those are recognised by host, whichever zone they came from.
 */

/** "https://zone.b-cdn.net/" → "https://zone.b-cdn.net" */
export function cleanBase(base: string): string {
  return base.trim().replace(/\/+$/, "");
}

function decode(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    return path; // a name with a bare "%"
  }
}

export function isBackblazeHost(url: string): boolean {
  try {
    return /(^|\.)backblazeb2\.com$/i.test(new URL(url).hostname);
  } catch {
    return false;
  }
}

/**
 * The file name in the bucket ("reels/clip.mp4") and, when the link says so,
 * the bucket. Null for links that aren't ours (external sites, local files).
 * `bases` are the CDN addresses in use now or before; any *.b-cdn.net host
 * counts too.
 */
export function parseMediaUrl(url: string, bases: string[] = []): { fileName: string; bucket: string | null } | null {
  const clean = url.trim().split(/[?#]/)[0];
  if (!/^https?:\/\//i.test(clean)) return null;
  let host: string;
  let path: string;
  try {
    host = new URL(clean).hostname.toLowerCase();
    path = clean.replace(/^https?:\/\/[^/]+/i, "");
  } catch {
    return null;
  }

  const found = (raw: string, bucket: string | null) => {
    const fileName = decode(raw.replace(/^\/+/, ""));
    // Never follow "." or ".." into another folder.
    if (!fileName || fileName.split("/").some((part) => part === "" || part === "." || part === "..")) return null;
    return { fileName, bucket };
  };

  // Backblaze's own form, also when a CDN keeps that path.
  const friendly = path.match(/^\/file\/([^/]+)\/(.+)$/);
  if (friendly) return found(friendly[2], decode(friendly[1]));

  // A CDN base that has a path of its own must win over the plain host rule.
  const matches = bases.map(cleanBase).filter((b) => b && clean.toLowerCase().startsWith(`${b.toLowerCase()}/`));
  const base = matches.sort((a, b) => b.length - a.length)[0];
  if (base) return found(clean.slice(base.length), null);

  if (host.endsWith(".b-cdn.net")) return found(path, null);

  // S3 forms: <bucket>.s3.<region>.backblazeb2.com/<name> and s3.<region>.backblazeb2.com/<bucket>/<name>
  const virtual = host.match(/^(.+)\.s3\.[a-z0-9-]+\.backblazeb2\.com$/);
  if (virtual) return found(path, virtual[1]);
  if (/^s3\.[a-z0-9-]+\.backblazeb2\.com$/.test(host)) {
    const m = path.match(/^\/([^/]+)\/(.+)$/);
    if (m) return found(m[2], decode(m[1]));
  }
  return null;
}

/** The link the database stores. The name is kept as it is in the bucket (the clean-up compares names). */
export function backblazeUrl(downloadUrl: string, bucketName: string, fileName: string): string {
  return `${cleanBase(downloadUrl)}/file/${bucketName}/${fileName}`;
}

/** The link sent to the app and the console. */
export function cdnUrl(base: string, fileName: string): string {
  return `${cleanBase(base)}/${fileName.split("/").map(encodeURIComponent).join("/")}`;
}

/** Which bucket settings a file belongs to, by its top folder. */
export function folderOfFile(fileName: string): "dramas" | "reels" | null {
  if (fileName.startsWith("dramas/")) return "dramas";
  if (fileName.startsWith("reels/") || fileName.startsWith("community/")) return "reels";
  return null;
}

/** Checks an address typed into Settings. Empty is fine (uses the default). Returns the problem, or null. */
export function mediaBaseProblem(value: string): string | null {
  const v = value.trim();
  if (!v) return null;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return "must be a full address, like https://your-zone.b-cdn.net";
  }
  if (u.protocol !== "https:") return "must start with https://";
  if (u.search || u.hash || u.username) return "must be only the address, with nothing after it like ?x=1";
  return null;
}
