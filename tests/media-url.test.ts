import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => ({ offline: false, tokens: [] as string[] }));
vi.mock("backblaze-b2", () => ({
  default: class {
    async authorize() {
      if (calls.offline) throw new Error("offline");
      return { data: { downloadUrl: "https://f005.backblazeb2.com", apiUrl: "https://api005.backblazeb2.com", authorizationToken: "t", accountId: "a", allowed: { capabilities: [] } } };
    }
    async getBucket() {
      return { data: { buckets: [{ bucketId: "0123456789abcdef01234567", bucketName: "drama-bucket", bucketType: "allPrivate" }] } };
    }
    async getDownloadAuthorization(a: { fileNamePrefix: string }) {
      calls.tokens.push(a.fileNamePrefix);
      return { data: { authorizationToken: "tok" } };
    }
  },
}));

import { b2PublicUrl, getUrlSigner, resolveOwnedFileName, toStoredUrl } from "@/lib/b2";
import { createDramaAdmin, createReelAdmin, getDb, getReelAdmin, saveEpisodeAdmin, updateSystemSettings } from "@/lib/db";
import { backblazeUrl, cdnUrl, mediaBaseProblem, parseMediaUrl } from "@/lib/mediaUrl";
import { convertStoredLinks, getStoredLinksReport, planLinkChanges } from "@/lib/storedLinks";

const B2 = "https://f005.backblazeb2.com/file/drama-bucket";

describe("media link helpers", () => {
  it("finds the file in every form a link was saved in", () => {
    const at = (u: string, bases?: string[]) => parseMediaUrl(u, bases)?.fileName ?? null;
    expect(at(`${B2}/reels/a.mp4`)).toBe("reels/a.mp4");
    expect(at("https://b2-pull-zone.b-cdn.net/reels/a.mp4?token=1")).toBe("reels/a.mp4");
    expect(at("https://any-future-zone.b-cdn.net/dramas/3-x/ep%201.mp4")).toBe("dramas/3-x/ep 1.mp4");
    expect(at("https://drama-bucket.s3.us-east-005.backblazeb2.com/reels/a.mp4")).toBe("reels/a.mp4");
    expect(at("https://s3.us-east-005.backblazeb2.com/drama-bucket/reels/a.mp4")).toBe("reels/a.mp4");
    expect(at("https://cdn.rayz.app/media/reels/a.mp4", ["https://cdn.rayz.app/media/"])).toBe("reels/a.mp4");
  });
  it("leaves other links alone and never follows ..", () => {
    expect(parseMediaUrl("https://cdn.rayz.app/reels/a.mp4")).toBeNull();
    expect(parseMediaUrl("https://cdn.rayz.app.evil.com/reels/a.mp4", ["https://cdn.rayz.app"])).toBeNull();
    expect(parseMediaUrl("/uploads/reels/a.mp4")).toBeNull();
    expect(parseMediaUrl("https://z.b-cdn.net/reels/%2e%2e/x.mp4")).toBeNull();
  });
  it("builds links and checks typed addresses", () => {
    expect(backblazeUrl("https://f005.backblazeb2.com/", "b", "reels/a.mp4")).toBe("https://f005.backblazeb2.com/file/b/reels/a.mp4");
    expect(cdnUrl("https://z.b-cdn.net/", "dramas/ep 1#.mp4")).toBe("https://z.b-cdn.net/dramas/ep%201%23.mp4");
    expect(mediaBaseProblem("")).toBeNull();
    expect(mediaBaseProblem("https://z.b-cdn.net/")).toBeNull();
    expect(mediaBaseProblem("z.b-cdn.net")).toMatch(/full address/);
    expect(mediaBaseProblem("http://z.b-cdn.net")).toMatch(/https/);
  });
});

describe("stored Backblaze links and pull zones", () => {
  beforeAll(async () => {
    await updateSystemSettings({ s3AccessKey: "k", s3SecretKey: "s", s3Bucket: "0123456789abcdef01234567" });
  });
  beforeEach(async () => {
    calls.offline = false;
    await updateSystemSettings({ b2DramasPublicUrl: "", b2ReelsPublicUrl: "", s3PublicUrl: "" });
  });

  it("stores Backblaze links whatever the pull zone is", async () => {
    await updateSystemSettings({ s3PublicUrl: "https://zone-a.b-cdn.net/" });
    expect(await b2PublicUrl("reels", "reels/new.mp4")).toBe(`${B2}/reels/new.mp4`);
    expect(await toStoredUrl("reels", "https://zone-a.b-cdn.net/reels/new.mp4")).toBe(`${B2}/reels/new.mp4`);
    expect(await toStoredUrl("reels", `${B2}/reels/new.mp4?Authorization=x`)).toBe(`${B2}/reels/new.mp4`);
    expect(await toStoredUrl("reels", "https://example.com/v.mp4")).toBe("https://example.com/v.mp4");
    expect(await toStoredUrl("reels", "https://f005.backblazeb2.com/file/other/v.mp4")).toBe("https://f005.backblazeb2.com/file/other/v.mp4");
    expect(await toStoredUrl("reels", undefined)).toBeUndefined();
  });

  it("sends every link from the zone set now, however it was stored", async () => {
    await updateSystemSettings({ s3PublicUrl: "https://cdn.old-domain.com" });
    await updateSystemSettings({ s3PublicUrl: "https://zone-b.b-cdn.net/" });
    const urls = [`${B2}/reels/a.mp4`, "https://b2-pull-zone.b-cdn.net/reels/a.mp4", "https://cdn.old-domain.com/reels/a.mp4"];
    const sign = await getUrlSigner("reels", urls);
    for (const u of urls) expect(sign(u)).toBe("https://zone-b.b-cdn.net/reels/a.mp4");
    expect(sign("https://example.com/v.mp4")).toBe("https://example.com/v.mp4");
    expect(await resolveOwnedFileName("reels", "https://cdn.old-domain.com/reels/a.mp4")).toBe("reels/a.mp4");
  });

  it("uses each folder's own zone, also for reels shown as episodes", async () => {
    await updateSystemSettings({ b2DramasPublicUrl: "https://d.b-cdn.net", b2ReelsPublicUrl: "https://r.b-cdn.net" });
    const sign = await getUrlSigner("dramas", []);
    expect(sign(`${B2}/dramas/1-x/e1.mp4`)).toBe("https://d.b-cdn.net/dramas/1-x/e1.mp4");
    expect(sign(`${B2}/community/u/1.mp4`)).toBe("https://r.b-cdn.net/community/u/1.mp4");
  });

  it("never sends payout receipts through the pull zone", async () => {
    await updateSystemSettings({ s3PublicUrl: "https://zone-c.b-cdn.net" });
    const url = "https://zone-c.b-cdn.net/payouts/receipts/r.jpg";
    expect((await getUrlSigner("payouts", [url], { scope: "file" }))(url)).toBe(`${B2}/payouts/receipts/r.jpg?Authorization=tok`);
    expect(calls.tokens).toContain("payouts/receipts/r.jpg");
  });

  it("converts older rows once and leaves the rest", async () => {
    await updateSystemSettings({ s3PublicUrl: "https://zone-d.b-cdn.net" });
    const mk = (videoUrl: string, thumbnailUrl?: string) => createReelAdmin({ title: "t", videoUrl, thumbnailUrl, isPublished: true });
    const a = await mk("https://b2-zone-0.b-cdn.net/reels/one.mp4", "https://b2-pull-zone.b-cdn.net/reels/one.jpg");
    const b = await mk("https://b2-zone-0.b-cdn.net/file/drama-bucket/reels/two.mp4");
    const c = await mk("https://b2-zone-0.b-cdn.net/reels/my%20clip.mp4");
    const d = await mk("https://example.com/v.mp4");
    const drama = await createDramaAdmin({ title: "D", cover: "https://b2-zone-0.b-cdn.net/dramas/c.jpg" } as never);
    await saveEpisodeAdmin(drama.dramaId, 1, { url: "https://b2-zone-0.b-cdn.net/dramas/e1.mp4" });

    expect((await getStoredLinksReport()).toConvert).toBe(6);
    const result = await convertStoredLinks();
    expect(result.converted).toBe(6);
    expect(result.report).toMatchObject({ toConvert: 0, backblaze: 6, external: 1, problems: [] });
    expect(await getReelAdmin(a.reelId)).toMatchObject({ videoUrl: `${B2}/reels/one.mp4`, thumbnailUrl: `${B2}/reels/one.jpg` });
    expect((await getReelAdmin(b.reelId))?.videoUrl).toBe(`${B2}/reels/two.mp4`);
    expect((await getReelAdmin(c.reelId))?.videoUrl).toBe(`${B2}/reels/my clip.mp4`);
    expect((await getReelAdmin(d.reelId))?.videoUrl).toBe("https://example.com/v.mp4");
    expect((await convertStoredLinks()).converted).toBe(0);
    // Nothing was queued for deletion.
    expect(await (await getDb()).get("SELECT COUNT(*) AS n FROM b2_delete_queue")).toMatchObject({ n: 0 });
  });

  it("plans the longer start before the shorter one", () => {
    const column = { table: "reels", column: "video_url", folder: "reels" } as const;
    const plan = planLinkChanges(column, ["https://z.b-cdn.net/reels/a.mp4", "https://z.b-cdn.net/file/b/reels/a.mp4"], () => `${B2}/reels/a.mp4`);
    expect(plan.map((p) => p.from)).toEqual(["https://z.b-cdn.net/file/b/", "https://z.b-cdn.net/"]);
  });

  it("keeps working when Backblaze can't be reached", async () => {
    await updateSystemSettings({ s3AccessKey: "other", s3PublicUrl: "https://zone-e.b-cdn.net" });
    calls.offline = true;
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await toStoredUrl("reels", "https://zone-e.b-cdn.net/reels/a.mp4")).toBe("https://zone-e.b-cdn.net/reels/a.mp4");
    expect((await getUrlSigner("reels", []))(`${B2}/reels/a.mp4`)).toBe("https://zone-e.b-cdn.net/reels/a.mp4");
    err.mockRestore();
  });
});
