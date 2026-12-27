import { getMediaCdnBase, getStoredUrlConverter, describeB2Error, type FolderType } from "@/lib/b2";
import { listStoredMediaUrls, replaceStoredUrl, replaceStoredUrlPrefix, type StoredMediaColumn } from "@/lib/db";
import { parseMediaUrl } from "@/lib/mediaUrl";

/**
 * Links saved before the database kept Backblaze links only: finds them and
 * rewrites them. Changes the link columns and nothing else, never touches a
 * file, and can be run again at any time (converted links are left alone).
 */

export type StoredLinksReport = {
  /** Where the app's links point now. */
  pullZones: { dramas: string; reels: string };
  backblaze: number;
  /** Links to one of our files that still name a pull zone (or another form). */
  toConvert: number;
  /** Links to other sites or another bucket; left as they are. */
  external: number;
  /** Hosts of the links to convert and of the external ones. */
  hosts: Record<string, number>;
  /** Folders that couldn't be checked, e.g. because Backblaze didn't answer. */
  problems: string[];
};

type Change = { column: StoredMediaColumn; from: string; to: string; exact: boolean };

export function planLinkChanges(column: StoredMediaColumn, urls: string[], convert: (url: string) => string): Change[] {
  const changes = new Map<string, Change>();
  for (const url of urls) {
    const to = convert(url);
    if (to === url) continue;
    const name = parseMediaUrl(to)?.fileName;
    // Same start and same name → one update for the whole group; signed or encoded links one by one.
    const grouped = name && !/[?%#]/.test(url) && url.endsWith(`/${name}`) && to.endsWith(`/${name}`);
    const change = grouped
      ? { column, from: url.slice(0, -name.length), to: to.slice(0, -name.length), exact: false }
      : { column, from: url, to, exact: true };
    changes.set(`${change.exact}|${change.from}`, change);
  }
  // Exact ones first, then the longest start first, so "zone/file/bucket/" isn't caught by "zone/".
  return [...changes.values()].sort((a, b) => Number(b.exact) - Number(a.exact) || b.from.length - a.from.length);
}

async function inspect(): Promise<{ report: StoredLinksReport; changes: Change[] }> {
  const [stored, dramas, reels] = await Promise.all([listStoredMediaUrls(), getMediaCdnBase("dramas"), getMediaCdnBase("reels")]);
  const report: StoredLinksReport = { pullZones: { dramas, reels }, backblaze: 0, toConvert: 0, external: 0, hosts: {}, problems: [] };
  const changes: Change[] = [];
  const converters = new Map<FolderType, ((url: string) => string) | null>();
  const count = (url: string) => {
    const host = url.replace(/^https?:\/\//i, "").split("/")[0].toLowerCase();
    report.hosts[host] = (report.hosts[host] ?? 0) + 1;
  };

  for (const { column, urls } of stored) {
    if (!urls.length) continue;
    if (!converters.has(column.folder)) {
      converters.set(
        column.folder,
        await getStoredUrlConverter(column.folder).catch((err) => {
          report.problems.push(`${column.folder}: ${describeB2Error(err)}`);
          return null;
        })
      );
    }
    const convert = converters.get(column.folder);
    if (!convert) continue;
    for (const url of urls) {
      if (convert(url) !== url) {
        report.toConvert++;
        count(url);
      } else if (/^https?:\/\/f\d+\.backblazeb2\.com\/file\//i.test(url)) {
        report.backblaze++;
      } else {
        report.external++;
        count(url);
      }
    }
    changes.push(...planLinkChanges(column, urls, convert));
  }
  return { report, changes };
}

export async function getStoredLinksReport(): Promise<StoredLinksReport> {
  return (await inspect()).report;
}

export async function convertStoredLinks(): Promise<{ converted: number; report: StoredLinksReport }> {
  const { changes } = await inspect();
  let converted = 0;
  for (const c of changes) {
    converted += c.exact ? await replaceStoredUrl(c.column, c.from, c.to) : await replaceStoredUrlPrefix(c.column, c.from, c.to);
  }
  return { converted, report: await getStoredLinksReport() };
}
