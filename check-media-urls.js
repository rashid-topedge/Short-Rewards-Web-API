
const BASE_URL = "http://localhost:3000/api";

const OLD_HOSTS = [
  "b2-pull-zone.b-cdn.net",
  "f005.backblazeb2.com",
];

const NEW_HOST = "b2-zone-0.b-cdn.net";

const PAGE_LIMIT = 50;

const stats = {
  dramas: {
    total: 0,
    old: 0,
    new: 0,
    missing: 0,
    other: 0,
  },
  reels: {
    total: 0,
    old: 0,
    new: 0,
    missing: 0,
    other: 0,
  },
};

const oldUrls = [];

async function fetchJson(url) {
  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${url}`);
  }

  return response.json();
}

function getItems(data, keys) {
  if (Array.isArray(data)) return data;

  for (const key of keys) {
    if (Array.isArray(data?.[key])) return data[key];
    if (Array.isArray(data?.data?.[key])) return data.data[key];
  }

  return [];
}

function getDramaId(drama) {
  return drama.drama_id ?? drama.dramaId ?? drama.id;
}

function getEpisodeUrl(episode) {
  return (
    episode.playUrl ||
    episode.play_url ||
    episode.videoUrl ||
    episode.video_url ||
    episode.url ||
    null
  );
}

function classifyUrl(url) {
  if (!url) return "missing";

  const hostname = (() => {
    try {
      return new URL(url).hostname.toLowerCase();
    } catch {
      return "";
    }
  })();

  if (OLD_HOSTS.includes(hostname)) return "old";
  if (hostname === NEW_HOST) return "new";

  return "other";
}

function recordUrl(type, url, details) {
  stats[type].total++;

  const status = classifyUrl(url);

  stats[type][status]++;

  if (status === "old") {
    oldUrls.push({
      type,
      ...details,
      url,
    });

    console.log(`  [OLD URL] ${url}`);
  } else if (status === "new") {
    console.log(`  [NEW CDN] ${url}`);
  } else if (status === "missing") {
    console.log("  [MISSING URL]");
  } else {
    console.log(`  [OTHER CDN] ${url}`);
  }
}

// ==========================================
// 1. CHECK DRAMAS AND EPISODES
// ==========================================

async function checkDramas() {
  console.log("\n==================================");
  console.log("          CHECKING DRAMAS");
  console.log("==================================\n");

  const response = await fetchJson(`${BASE_URL}/dramas`);

  const dramas = getItems(response, [
    "items",
    "dramas",
  ]);

  console.log(`Found ${dramas.length} dramas\n`);

  for (const drama of dramas) {
    const dramaId = getDramaId(drama);

    if (dramaId == null) continue;

    console.log(`Checking Drama: ${dramaId}`);

    try {
      const data = await fetchJson(
        `${BASE_URL}/dramas/${encodeURIComponent(dramaId)}/episodes`
      );

      const episodes = getItems(data, [
        "items",
        "episodes",
      ]);

      console.log(`Episodes: ${episodes.length}`);

      for (const episode of episodes) {
        const episodeId =
          episode.episode_id ??
          episode.episodeId ??
          episode.id;

        recordUrl(
          "dramas",
          getEpisodeUrl(episode),
          {
            dramaId,
            episodeId,
          }
        );
      }
    } catch (error) {
      console.error(
        `[DRAMA ERROR] ${dramaId}:`,
        error.message
      );
    }

    console.log("");
  }
}

// ==========================================
// 2. CHECK REELS WITH CURSOR PAGINATION
// ==========================================

async function checkReels() {
  console.log("\n==================================");
  console.log("          CHECKING REELS");
  console.log("==================================\n");

  let cursor = null;
  let page = 1;
  const seenCursors = new Set();

  while (true) {
    const params = new URLSearchParams();

    params.set("limit", String(PAGE_LIMIT));

    if (cursor !== null) {
      params.set("cursor", String(cursor));
    }

    const url = `${BASE_URL}/reels?${params.toString()}`;

    console.log(`Fetching Reels Page ${page}`);
    console.log(`Cursor: ${cursor ?? "START"}`);

    try {
      const data = await fetchJson(url);

      const reels = getItems(data, ["items"]);

      console.log(`Reels found: ${reels.length}\n`);

      if (reels.length === 0) {
        console.log("No more reels found.");
        break;
      }

      for (const reel of reels) {
        const reelId =
          reel.reelId ??
          reel.reel_id ??
          reel.id;

        console.log(`Checking Reel: ${reelId}`);

        recordUrl(
          "reels",
          reel.videoUrl ??
            reel.video_url ??
            null,
          {
            reelId,
            field: "videoUrl",
          }
        );

        recordUrl(
          "reels",
          reel.thumbnailUrl ??
            reel.thumbnail_url ??
            null,
          {
            reelId,
            field: "thumbnailUrl",
          }
        );
      }

      const nextCursor = data.nextCursor ?? null;

      console.log(`\nNext Cursor: ${nextCursor ?? "END"}\n`);

      if (nextCursor === null) {
        break;
      }

      if (seenCursors.has(String(nextCursor))) {
        console.log("[WARNING] Repeated cursor detected. Stopping.");
        break;
      }

      seenCursors.add(String(nextCursor));

      cursor = nextCursor;
      page++;

    } catch (error) {
      console.error(
        `[REELS ERROR] Page ${page}:`,
        error.message
      );

      break;
    }
  }
}

// ==========================================
// 3. FINAL REPORT
// ==========================================

function printSummary() {
  console.log("\n==================================");
  console.log("          FINAL REPORT");
  console.log("==================================\n");

  console.table([
    {
      Type: "Dramas",
      Checked: stats.dramas.total,
      Old: stats.dramas.old,
      New: stats.dramas.new,
      Missing: stats.dramas.missing,
      Other: stats.dramas.other,
    },
    {
      Type: "Reels",
      Checked: stats.reels.total,
      Old: stats.reels.old,
      New: stats.reels.new,
      Missing: stats.reels.missing,
      Other: stats.reels.other,
    },
  ]);

  const totalOld =
    stats.dramas.old + stats.reels.old;

  console.log(`\nTOTAL OLD URLS: ${totalOld}`);

  if (oldUrls.length > 0) {
    console.log("\nOLD URL DETAILS:");

    console.table(oldUrls);
  } else {
    console.log("\nNo old CDN URLs found!");
  }

  console.log("\n==================================");
}

// ==========================================
// MAIN
// ==========================================

async function main() {
  console.log("MEDIA URL AUDIT STARTED");

  await checkDramas();
  await checkReels();

  printSummary();
}

main().catch((error) => {
  console.error("FATAL ERROR:", error);
  process.exitCode = 1;
});
