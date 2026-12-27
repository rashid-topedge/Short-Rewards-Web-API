import B2, { B2Bucket } from "backblaze-b2";
import { getSystemSettings } from "@/lib/db";
import fs from "fs";
import path from "path";
import { backblazeUrl, cdnUrl, cleanBase, folderOfFile, isBackblazeHost, parseMediaUrl } from "@/lib/mediaUrl";

export type FolderType = "dramas" | "reels" | "payouts";

/** Pull zone used while none is set on Settings or in the environment. */
export const DEFAULT_MEDIA_CDN_URL = "https://b2-zone-0.b-cdn.net/";

export interface B2Config {
  keyId: string;
  applicationKey: string;
  bucketId: string;
  endpoint: string;
}

interface CachedClient {
  client: B2;
  authorizedAt: number;
  downloadUrl?: string;
  apiUrl?: string;
  authorizationToken?: string;
  accountId?: string;
  s3ApiUrl?: string;
  capabilities?: string[];
  /** Set when the key only works for one bucket. */
  allowedBucket?: { id: string; name: string } | null;
}

// In-memory cache for authorized B2 clients (auth tokens last 24h)
const clientCache = new Map<string, CachedClient>();

/**
 * Resolves B2 credentials for a specific folder category (dramas, reels, payouts)
 * checking per-bucket overrides first, then global S3/B2 keys, then environment variables.
 */
export async function getB2ConfigForFolder(folderType: FolderType): Promise<B2Config | null> {
  const settings = await getSystemSettings();

  let keyId = "";
  let applicationKey = "";
  let bucketId = "";
  const endpoint = settings.s3Endpoint || process.env.B2_ENDPOINT || "s3.us-west-004.backblazeb2.com";

  if (folderType === "dramas") {
    keyId = settings.b2DramasKeyId || settings.s3AccessKey || process.env.B2_DRAMAS_KEY_ID || process.env.B2_KEY_ID || "";
    applicationKey = settings.b2DramasAppKey || settings.s3SecretKey || process.env.B2_DRAMAS_APP_KEY || process.env.B2_APPLICATION_KEY || "";
    bucketId = settings.b2DramasBucketId || settings.s3Bucket || process.env.B2_DRAMAS_BUCKET_ID || process.env.B2_BUCKET_ID || "";
  } else if (folderType === "reels") {
    keyId = settings.b2ReelsKeyId || settings.s3AccessKey || process.env.B2_REELS_KEY_ID || process.env.B2_KEY_ID || "";
    applicationKey = settings.b2ReelsAppKey || settings.s3SecretKey || process.env.B2_REELS_APP_KEY || process.env.B2_APPLICATION_KEY || "";
    bucketId = settings.b2ReelsBucketId || settings.s3Bucket || process.env.B2_REELS_BUCKET_ID || process.env.B2_BUCKET_ID || "";
  } else if (folderType === "payouts") {
    keyId = settings.b2PayoutsKeyId || settings.s3AccessKey || process.env.B2_PAYOUTS_KEY_ID || process.env.B2_KEY_ID || "";
    applicationKey = settings.b2PayoutsAppKey || settings.s3SecretKey || process.env.B2_PAYOUTS_APP_KEY || process.env.B2_APPLICATION_KEY || "";
    bucketId = settings.b2PayoutsBucketId || settings.s3Bucket || process.env.B2_PAYOUTS_BUCKET_ID || process.env.B2_BUCKET_ID || "";
  }

  keyId = keyId.trim();
  applicationKey = applicationKey.trim();
  bucketId = bucketId.trim();

  if (keyId && applicationKey && bucketId) {
    return {
      keyId,
      applicationKey,
      // The general S3 settings hold the bucket NAME; B2's own API needs the ID.
      bucketId: await resolveBucketId(keyId, applicationKey, bucketId),
      endpoint,
    };
  }

  return null;
}

/** B2 bucket IDs are 24 hex characters; bucket names can't look like that (no capitals, usually words). */
function looksLikeBucketId(value: string): boolean {
  return /^[0-9a-f]{24}$/i.test(value);
}

// name → ID (or the value itself when the lookup found nothing, retried after 10 minutes)
const bucketIdByName = new Map<string, { id: string; at: number; found: boolean }>();
const BUCKET_LOOKUP_RETRY_MS = 10 * 60 * 1000;

/**
 * Accepts a bucket ID or a bucket name (e.g. from the S3 "Bucket" setting) and
 * returns the ID. Names are looked up once per server and cached. If the lookup
 * fails, the value is returned unchanged and the B2 call reports the problem.
 */
async function resolveBucketId(keyId: string, applicationKey: string, value: string): Promise<string> {
  if (looksLikeBucketId(value)) return value;
  const cacheKey = `${keyId}:${value}`;
  const cached = bucketIdByName.get(cacheKey);
  if (cached && (cached.found || Date.now() - cached.at < BUCKET_LOOKUP_RETRY_MS)) return cached.id;
  try {
    const { client } = await getB2Client(keyId, applicationKey);
    // getBucket sends bucketName to b2_list_buckets (listBuckets in this library ignores it),
    // which also works for keys restricted to that one bucket.
    const res = await client.getBucket({ bucketName: value });
    const match = ((res.data?.buckets || []) as B2Bucket[]).find((b) => b.bucketName === value);
    if (match?.bucketId) {
      bucketIdByName.set(cacheKey, { id: match.bucketId, at: Date.now(), found: true });
      return match.bucketId;
    }
  } catch (err) {
    console.error(`Couldn't look up the B2 bucket named "${value}":`, describeB2Error(err));
  }
  bucketIdByName.set(cacheKey, { id: value, at: Date.now(), found: false });
  return value;
}

/**
 * A readable message for a failed B2 call. The B2 library only says "Request
 * failed with status code 400"; Backblaze's own reason is in the response body.
 */
export function describeB2Error(err: unknown): string {
  const e = err as { message?: string; response?: { status?: number; data?: { code?: string; message?: string } } };
  const data = e?.response?.data;
  if (data && (data.message || data.code)) {
    return `Backblaze ${e.response?.status ?? ""} ${data.code ?? ""}: ${data.message ?? ""}`.replace(/\s+/g, " ").trim();
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * Obtains an authorized Backblaze B2 client, reusing cached tokens if still valid (< 20 hours).
 */
export async function getB2Client(keyId: string, applicationKey: string): Promise<{ client: B2; downloadUrl: string }> {
  const cacheKey = `${keyId}:${applicationKey}`;
  const now = Date.now();
  const cached = clientCache.get(cacheKey);

  // B2 tokens are valid for 24h, refresh every 18 hours (64800000ms)
  if (cached && now - cached.authorizedAt < 18 * 60 * 60 * 1000) {
    return {
      client: cached.client,
      downloadUrl: cached.downloadUrl || "",
    };
  }

  const client = new B2({
    applicationKeyId: keyId,
    applicationKey: applicationKey,
    retry: { retries: 3 },
  });

  const authRes = await client.authorize();
  const downloadUrl = authRes.data.downloadUrl;
  const apiUrl = authRes.data.apiUrl;

  clientCache.set(cacheKey, {
    client,
    authorizedAt: now,
    downloadUrl,
    apiUrl,
    authorizationToken: authRes.data.authorizationToken,
    accountId: authRes.data.accountId,
    s3ApiUrl: authRes.data.s3ApiUrl,
    capabilities: authRes.data.allowed?.capabilities,
    allowedBucket:
      authRes.data.allowed?.bucketId && authRes.data.allowed.bucketName
        ? { id: authRes.data.allowed.bucketId, name: authRes.data.allowed.bucketName }
        : null,
  });

  return { client, downloadUrl };
}

/** Raw account details from the (cached) authorization, for native API calls the library doesn't wrap. */
export async function getB2AuthInfo(
  keyId: string,
  applicationKey: string
): Promise<{ client: B2; apiUrl: string; authorizationToken: string; accountId: string; s3ApiUrl: string | null; capabilities: string[] }> {
  const { client } = await getB2Client(keyId, applicationKey);
  const c = clientCache.get(`${keyId}:${applicationKey}`);
  return {
    client,
    apiUrl: c?.apiUrl || "",
    authorizationToken: c?.authorizationToken || "",
    accountId: c?.accountId || "",
    s3ApiUrl: c?.s3ApiUrl || null,
    capabilities: c?.capabilities || [],
  };
}

/**
 * Tests credentials and bucket accessibility against Backblaze B2 API.
 */
export async function testB2Connection(creds: {
  keyId: string;
  applicationKey: string;
  bucketId: string;
}): Promise<{
  success: boolean;
  bucketName?: string;
  bucketType?: string;
  message: string;
}> {
  try {
    const { keyId, applicationKey, bucketId } = creds;
    if (!keyId || !applicationKey || !bucketId) {
      return {
        success: false,
        message: "Missing required parameters: Key ID, Application Key, and Bucket ID are required.",
      };
    }

    const { client } = await getB2Client(keyId, applicationKey);
    const bucketsRes = await client.listBuckets();
    const buckets = bucketsRes.data.buckets || [];
    const matched = buckets.find((b: B2Bucket) => b.bucketId === bucketId);

    if (matched) {
      return {
        success: true,
        bucketName: matched.bucketName,
        bucketType: matched.bucketType,
        message: `Successfully connected to bucket "${matched.bucketName}" (${matched.bucketType})!`,
      };
    }

    // Try getBucket directly in case listBuckets is restricted by application key permissions
    try {
      const singleBucket = await client.getBucket({ bucketId });
      const b = singleBucket.data.buckets?.[0];
      if (b) {
        return {
          success: true,
          bucketName: b.bucketName,
          bucketType: b.bucketType,
          message: `Successfully connected to bucket "${b.bucketName}"!`,
        };
      }
    } catch {
      // Ignore inner getBucket error
    }

    return {
      success: false,
      message: `Authentication succeeded, but bucket ID "${bucketId}" was not found or the application key has insufficient bucket permissions.`,
    };
  } catch (err: unknown) {
    const errorMsg = err instanceof Error ? err.message : String(err);
    return {
      success: false,
      message: `B2 Connection Failed: ${errorMsg}`,
    };
  }
}

// A bucket's name never changes, but its type (private / public) can be switched
// in Backblaze, so re-check every 10 minutes (signing depends on it).
const BUCKET_INFO_TTL_MS = 10 * 60 * 1000;
const bucketInfoCache = new Map<string, { bucketName: string | null; bucketType: string | null; at: number }>();

async function getBucketInfo(
  client: B2,
  bucketId: string,
  fresh = false
): Promise<{ bucketName: string | null; bucketType: string | null }> {
  const cached = bucketInfoCache.get(bucketId);
  if (cached && !fresh && Date.now() - cached.at < BUCKET_INFO_TTL_MS) return cached;

  let info: { bucketName: string | null; bucketType: string | null } = { bucketName: null, bucketType: null };
  try {
    const single = await client.getBucket({ bucketId });
    const b = single.data.buckets?.[0];
    if (b?.bucketName) info = { bucketName: b.bucketName, bucketType: b.bucketType ?? null };
  } catch {
    // ignore
  }
  if (!info.bucketName) {
    try {
      const list = await client.listBuckets();
      const match = (list.data?.buckets || []).find((b: B2Bucket) => b.bucketId === bucketId);
      if (match?.bucketName) info = { bucketName: match.bucketName, bucketType: match.bucketType ?? null };
    } catch {
      // ignore
    }
  }
  if (info.bucketName) bucketInfoCache.set(bucketId, { ...info, at: Date.now() });
  return info;
}

/** Bucket name and type ("allPrivate" / "allPublic") for a bucket ID. Cached. */
export async function getBucketDetails(
  client: B2,
  bucketId: string,
  options: { fresh?: boolean } = {}
): Promise<{ bucketName: string | null; bucketType: string | null }> {
  return getBucketInfo(client, bucketId, options.fresh === true);
}

/**
 * Resolves the bucket name from a bucket ID using the B2 client (server-side). Cached.
 */
export async function resolveBucketName(client: B2, bucketId: string): Promise<string | null> {
  return (await getBucketInfo(client, bucketId)).bucketName;
}

/** The bucket's name for links; from the key itself when the bucket can't be looked up. */
async function requireBucketName(client: B2, config: B2Config): Promise<string> {
  const name =
    (await resolveBucketName(client, config.bucketId)) ??
    [...clientCache.values()].find((c) => c.client === client && c.allowedBucket?.id === config.bucketId)?.allowedBucket?.name;
  // A made-up link would be saved in the database and never open.
  if (!name) throw new Error(`Couldn't look up the name of Backblaze bucket ${config.bucketId}.`);
  return name;
}

/** The pull zone (CDN address) links go out with, from Settings, else the environment, else the default. */
export async function getMediaCdnBase(folderType: "dramas" | "reels"): Promise<string> {
  const settings = await getSystemSettings();
  const own = folderType === "dramas" ? settings.b2DramasPublicUrl : settings.b2ReelsPublicUrl;
  const env = folderType === "dramas" ? process.env.B2_DRAMAS_PUBLIC_URL : process.env.B2_REELS_PUBLIC_URL;
  return cleanBase(own || settings.s3PublicUrl || env || process.env.B2_PUBLIC_URL || DEFAULT_MEDIA_CDN_URL);
}

/** Every CDN address links may have been saved with: the ones in use, the default and earlier ones. */
export async function knownMediaBases(): Promise<string[]> {
  const settings = await getSystemSettings();
  return [
    settings.b2DramasPublicUrl,
    settings.b2ReelsPublicUrl,
    settings.b2PayoutsPublicUrl,
    settings.s3PublicUrl,
    process.env.B2_DRAMAS_PUBLIC_URL,
    process.env.B2_REELS_PUBLIC_URL,
    process.env.B2_PAYOUTS_PUBLIC_URL,
    process.env.B2_PUBLIC_URL,
    DEFAULT_MEDIA_CDN_URL,
    ...(settings.pastPublicUrls ?? []),
  ].filter((v): v is string => Boolean(v?.trim()));
}

/**
 * Turns any link to one of our files (pull zone, S3 or Backblaze form, signed
 * or not) into the plain Backblaze link the database stores. External links,
 * other buckets and local files come back unchanged.
 */
export async function getStoredUrlConverter(folderType: FolderType): Promise<(url: string) => string> {
  const config = await getB2ConfigForFolder(folderType);
  if (!config) return (url) => url.trim();
  const { client, downloadUrl } = await getB2Client(config.keyId, config.applicationKey);
  const [bucketName, bases] = await Promise.all([requireBucketName(client, config), knownMediaBases()]);
  return (url) => {
    const file = parseMediaUrl(url, bases);
    if (!file || (file.bucket !== null && file.bucket !== bucketName && file.bucket !== config.bucketId)) return url.trim();
    return backblazeUrl(downloadUrl, bucketName, file.fileName);
  };
}

/** One link, before saving it. If Backblaze can't be reached the link is kept as sent (it still works). */
export async function toStoredUrl<T extends string | null | undefined>(folderType: FolderType, url: T): Promise<T> {
  if (!url || !/^https?:\/\//i.test(url.trim())) return url;
  try {
    return (await getStoredUrlConverter(folderType))(url) as T;
  } catch (err) {
    console.error(`Couldn't work out the Backblaze link for a ${folderType} file:`, describeB2Error(err));
    return url;
  }
}

const B2_MIN_PART_SIZE = 5 * 1024 * 1024; // 5MB minimum per part for B2 Large Files

/**
 * Uploads a buffer to Backblaze B2, automatically switching to Large File
 * multipart upload if buffer > 5MB.
 */
export async function uploadBufferToB2(options: {
  folderType: FolderType;
  b2FileName: string;
  buffer: Buffer;
  mimeType?: string;
}): Promise<{ url: string; fileId?: string; storage: "b2" }> {
  const { folderType, b2FileName, buffer, mimeType } = options;
  const config = await getB2ConfigForFolder(folderType);

  if (!config) {
    throw new Error(`No Backblaze B2 configuration found for bucket category: ${folderType}`);
  }

  const { client, downloadUrl } = await getB2Client(config.keyId, config.applicationKey);
  const bucketName = await requireBucketName(client, config);
  const fileSize = buffer.length;

  // Single file upload for files <= 5MB
  if (fileSize <= B2_MIN_PART_SIZE) {
    const uploadUrlRes = await client.getUploadUrl({ bucketId: config.bucketId });
    const { uploadUrl, authorizationToken } = uploadUrlRes.data;

    const res = await client.uploadFile({
      uploadUrl,
      uploadAuthToken: authorizationToken,
      fileName: b2FileName,
      data: buffer,
      mime: mimeType || "application/octet-stream",
    });

    return {
      url: backblazeUrl(downloadUrl, bucketName, b2FileName),
      fileId: res.data.fileId,
      storage: "b2",
    };
  }

  // Large file multipart upload for files > 5MB
  const startRes = await client.startLargeFile({
    bucketId: config.bucketId,
    fileName: b2FileName,
    contentType: mimeType || "application/octet-stream",
  });

  const fileId = startRes.data.fileId;
  const partSha1Array: string[] = [];

  try {
    let offset = 0;
    let partNumber = 1;

    while (offset < fileSize) {
      const nextOffset = Math.min(offset + B2_MIN_PART_SIZE, fileSize);
      const partBuffer = buffer.subarray(offset, nextOffset);

      // Backblaze upload part URLs should be fresh per part
      const partUrlRes = await client.getUploadPartUrl({ fileId });
      const { uploadUrl, authorizationToken } = partUrlRes.data;

      const uploadRes = await client.uploadPart({
        uploadUrl,
        uploadAuthToken: authorizationToken,
        partNumber,
        data: partBuffer,
      });

      partSha1Array.push(uploadRes.data.contentSha1);
      offset = nextOffset;
      partNumber++;
    }

    await client.finishLargeFile({
      fileId,
      partSha1Array,
    });

    return {
      url: backblazeUrl(downloadUrl, bucketName, b2FileName),
      fileId,
      storage: "b2",
    };
  } catch (largeFileErr) {
    // If multipart fails, attempt cancellation to avoid orphaned parts charges
    try {
      await client.cancelLargeFile({ fileId });
    } catch {
      // Ignore cancellation error
    }
    throw largeFileErr;
  }
}

/**
 * Fallback storage: saves file locally inside `public/uploads/{folderType}/{targetName}/{filename}`
 */
export function saveBufferLocally(options: {
  folderType: FolderType;
  targetName?: string;
  fileName: string;
  buffer: Buffer;
}): { url: string; storage: "local" } {
  const { folderType, targetName, fileName, buffer } = options;
  const sanitizedFilename = fileName.replace(/[^a-zA-Z0-9._-]/g, "_");

  // Reels are stored flat in a single folder (no nested subfolder).
  const isFlat = folderType === "reels" || !targetName;

  if (isFlat) {
    const uploadDir = path.resolve(process.cwd(), "public", "uploads", folderType);
    fs.mkdirSync(uploadDir, { recursive: true });
    const fullPath = path.join(uploadDir, sanitizedFilename);
    fs.writeFileSync(fullPath, buffer);
    return {
      url: `/uploads/${folderType}/${sanitizedFilename}`,
      storage: "local",
    };
  }

  const sanitizedTarget = targetName.replace(/[^a-zA-Z0-9._-]/g, "_");
  const uploadDir = path.resolve(process.cwd(), "public", "uploads", folderType, sanitizedTarget);
  fs.mkdirSync(uploadDir, { recursive: true });

  const fullPath = path.join(uploadDir, sanitizedFilename);
  fs.writeFileSync(fullPath, buffer);

  return {
    url: `/uploads/${folderType}/${sanitizedTarget}/${sanitizedFilename}`,
    storage: "local",
  };
}

// ==========================================
// SIGNED DOWNLOAD URLS (cached)
// ==========================================

// One download token per (bucket, top-level folder), valid 7 days and reused
// for 6, so serving a feed of N videos costs zero B2 API calls on a warm instance.
const DOWNLOAD_TOKEN_VALID_SECONDS = 7 * 24 * 60 * 60;
const DOWNLOAD_TOKEN_REUSE_MS = 6 * 24 * 60 * 60 * 1000;
const downloadTokenCache = new Map<string, { token: string | null; fetchedAt: number }>();

async function getDownloadToken(client: B2, bucketId: string, prefix: string): Promise<string | null> {
  const key = `${bucketId}:${prefix}`;
  const cached = downloadTokenCache.get(key);
  if (cached && Date.now() - cached.fetchedAt < DOWNLOAD_TOKEN_REUSE_MS) return cached.token;

  let token: string | null = null;
  try {
    const res = await client.getDownloadAuthorization({
      bucketId,
      fileNamePrefix: prefix,
      validDurationInSeconds: DOWNLOAD_TOKEN_VALID_SECONDS,
    });
    token = res.data?.authorizationToken ?? null;
  } catch (err) {
    console.error("B2 getDownloadAuthorization failed:", err);
    return cached?.token ?? null; // keep serving the old token rather than none
  }
  if (downloadTokenCache.size > 5000) downloadTokenCache.clear(); // per-file tokens: keep memory bounded
  downloadTokenCache.set(key, { token, fetchedAt: Date.now() });
  return token;
}

/** Token scope for a file: its top-level folder ("reels/"), or the file itself if at bucket root. */
function tokenPrefixFor(fileName: string): string {
  const slash = fileName.indexOf("/");
  return slash >= 0 ? fileName.slice(0, slash + 1) : fileName;
}

/**
 * Returns a function that turns stored links into links that open.
 *
 * - Dramas and reels: the pull zone set on Settings (or, when that address is a
 *   Backblaze one, a signed Backblaze link).
 * - Payout receipts: always a signed Backblaze link, never the CDN, because a
 *   pull zone would serve them to anyone who has the address.
 *
 * Pass the URLs you will sign so all B2 calls (normally none on a warm
 * instance, thanks to caching) happen up front; the returned function is sync.
 * Links that aren't ours come back unchanged.
 */
export async function getUrlSigner(
  folderType: FolderType,
  urls: string[],
  options: { scope?: "folder" | "file" } = {}
): Promise<(url: string) => string> {
  const bases = await knownMediaBases();
  if (folderType === "payouts") return signBackblazeUrls(folderType, urls, bases, options.scope);

  const zones = { dramas: await getMediaCdnBase("dramas"), reels: await getMediaCdnBase("reels") };
  const direct = isBackblazeHost(zones[folderType]) ? await signBackblazeUrls(folderType, urls, bases, options.scope) : null;
  return (url: string) => {
    const file = url ? parseMediaUrl(url, bases) : null;
    if (!file) return url;
    // A drama can show reels as its episodes, so the file's own folder decides the zone.
    const zone = zones[folderOfFile(file.fileName) ?? folderType];
    if (isBackblazeHost(zone)) return direct ? direct(url) : url;
    return cdnUrl(zone, file.fileName);
  };
}

/** Links straight to Backblaze; private buckets get a download token scoped to the file's top folder (or the file). */
async function signBackblazeUrls(
  folderType: FolderType,
  urls: string[],
  bases: string[],
  scope: "folder" | "file" = "folder"
): Promise<(url: string) => string> {
  const identity = (url: string) => url;
  const config = await getB2ConfigForFolder(folderType);
  if (!config) return identity;
  const prefixFor = scope === "file" ? (name: string) => name : tokenPrefixFor;

  try {
    const { client, downloadUrl } = await getB2Client(config.keyId, config.applicationKey);
    const bucketName = await requireBucketName(client, config);
    const { bucketType } = await getBucketInfo(client, config.bucketId);
    const fileNameOf = (url: string) => {
      const file = url ? parseMediaUrl(url, bases) : null;
      return file && (file.bucket === null || file.bucket === bucketName || file.bucket === config.bucketId) ? file.fileName : null;
    };

    const tokens = new Map<string, string | null>();
    if (bucketType !== "allPublic") {
      const prefixes = new Set(urls.map(fileNameOf).filter((n): n is string => n !== null).map(prefixFor));
      await Promise.all([...prefixes].map(async (p) => tokens.set(p, await getDownloadToken(client, config.bucketId, p))));
    }
    return (url: string) => {
      const name = fileNameOf(url);
      if (!name) return url;
      const link = cdnUrl(`${cleanBase(downloadUrl)}/file/${bucketName}`, name);
      const token = tokens.get(prefixFor(name));
      return token ? `${link}?Authorization=${encodeURIComponent(token)}` : link;
    };
  } catch (err) {
    console.error(`Failed to prepare B2 URL signer for ${folderType}:`, err);
    return identity;
  }
}

// ==========================================
// STREAMED LARGE-FILE UPLOADS (one chunk = one B2 part)
// ==========================================

/** B2 requires every part except the last to be at least 5 MB. */
export const B2_MIN_PART_BYTES = 5_000_000;

async function requireConfig(folderType: FolderType): Promise<{ config: B2Config; client: B2; downloadUrl: string }> {
  const config = await getB2ConfigForFolder(folderType);
  if (!config) throw new Error(`No Backblaze B2 configuration found for bucket category: ${folderType}`);
  const { client, downloadUrl } = await getB2Client(config.keyId, config.applicationKey);
  return { config, client, downloadUrl };
}

export async function b2StartLargeFile(folderType: FolderType, b2FileName: string, mimeType?: string): Promise<string> {
  const { config, client } = await requireConfig(folderType);
  const res = await client.startLargeFile({
    bucketId: config.bucketId,
    fileName: b2FileName,
    contentType: mimeType || "application/octet-stream",
  });
  return res.data.fileId;
}

/** Uploads one part; returns its SHA-1 (needed to finish the file). */
export async function b2UploadPart(folderType: FolderType, fileId: string, partNumber: number, data: Buffer): Promise<string> {
  const { client } = await requireConfig(folderType);
  const urlRes = await client.getUploadPartUrl({ fileId });
  const res = await client.uploadPart({
    uploadUrl: urlRes.data.uploadUrl,
    uploadAuthToken: urlRes.data.authorizationToken,
    partNumber,
    data,
  });
  return res.data.contentSha1;
}

export async function b2FinishLargeFile(folderType: FolderType, fileId: string, partSha1Array: string[]): Promise<void> {
  const { client } = await requireConfig(folderType);
  await client.finishLargeFile({ fileId, partSha1Array });
}

export async function b2CancelLargeFile(folderType: FolderType, fileId: string): Promise<void> {
  const { client } = await requireConfig(folderType);
  await client.cancelLargeFile({ fileId });
}

/** The file's plain Backblaze link, as stored in the database. */
export async function b2PublicUrl(folderType: FolderType, b2FileName: string): Promise<string> {
  const { config, client, downloadUrl } = await requireConfig(folderType);
  return backblazeUrl(downloadUrl, await requireBucketName(client, config), b2FileName);
}

/** True if a file with exactly this name exists in the folder's bucket. */
export async function b2FileExists(folderType: FolderType, b2FileName: string): Promise<boolean> {
  const { config, client } = await requireConfig(folderType);
  const res = await client.listFileNames({ bucketId: config.bucketId, startFileName: b2FileName, maxFileCount: 1 });
  return res.data?.files?.[0]?.fileName === b2FileName;
}

// ==========================================
// DELETING FILES
// ==========================================

/**
 * Turns a stored media URL into a B2 file name in the folder's configured bucket.
 * Returns null for anything that isn't ours (external links, other buckets), so
 * we never delete by name in the wrong bucket.
 */
export async function resolveOwnedFileName(folderType: FolderType, url: string): Promise<string | null> {
  const config = await getB2ConfigForFolder(folderType);
  if (!config) return null;
  const file = parseMediaUrl(url, await knownMediaBases());
  if (!file) return null;
  if (file.bucket !== null && file.bucket !== config.bucketId) {
    const { client } = await getB2Client(config.keyId, config.applicationKey);
    if (file.bucket !== (await requireBucketName(client, config))) return null;
  }
  return file.fileName;
}

/** Deletes every stored version of a file. Returns how many versions were removed (0 = already gone). */
export async function b2DeleteFile(folderType: FolderType, fileName: string): Promise<number> {
  const { config, client } = await requireConfig(folderType);
  let deleted = 0;
  let startFileName: string | undefined = fileName;
  let startFileId: string | undefined;
  for (;;) {
    const res = await client.listFileVersions({
      bucketId: config.bucketId,
      startFileName,
      startFileId,
      maxFileCount: 100,
      prefix: fileName,
    });
    const versions = (res.data?.files || []).filter((f) => f.fileName === fileName);
    for (const v of versions) {
      await client.deleteFileVersion({ fileId: v.fileId, fileName: v.fileName });
      deleted++;
    }
    if (res.data?.nextFileName !== fileName || !res.data?.nextFileId) break;
    startFileName = res.data.nextFileName;
    startFileId = res.data.nextFileId;
  }
  return deleted;
}

/** Lists finished files under a prefix (used by the orphan scan). */
export async function b2ListFiles(
  folderType: FolderType,
  prefix: string
): Promise<{ fileName: string; size: number; uploadedAt: number }[]> {
  const { config, client } = await requireConfig(folderType);
  const out: { fileName: string; size: number; uploadedAt: number }[] = [];
  let startFileName: string | undefined;
  for (;;) {
    const res = await client.listFileNames({ bucketId: config.bucketId, prefix, startFileName, maxFileCount: 1000 });
    for (const f of res.data?.files || []) {
      out.push({ fileName: f.fileName, size: f.contentLength, uploadedAt: f.uploadTimestamp });
    }
    if (!res.data?.nextFileName) break;
    startFileName = res.data.nextFileName;
  }
  return out;
}
