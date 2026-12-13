
const BASE_URL = "http://localhost:3000/api";

const OLD_HOSTS = [
  "b2-pull-zone.b-cdn.net",
  "f005.backblazeb2.com",
];

const NEW_HOST = "b2-zone-0.b-cdn.net";

async function fetchJson(url) {
  const response = await fetch(url);

  if (!response.ok) {
    throw new Error(
      `HTTP ${response.status} - ${url}`
    );
  }

  return response.json();
}

function findDramaList(data) {
  if (Array.isArray(data)) return data;

  return (
    data?.items ||
    data?.dramas ||
    data?.data?.items ||
    data?.data?.dramas ||
    []
  );
}

function findEpisodes(data) {
  if (Array.isArray(data)) return data;

  return (
    data?.items ||
    data?.episodes ||
    data?.data?.items ||
    data?.data?.episodes ||
    []
  );
}

function getPlayUrl(episode) {
  return (
    episode.playUrl ||
    episode.play_url ||
    episode.videoUrl ||
    episode.video_url ||
    episode.url ||
    null
  );
}

function isOldUrl(url) {
  if (!url) return false;

  return OLD_HOSTS.some((host) =>
    url.toLowerCase().includes(host)
  );
}

async function main() {
  console.log("\n==================================");
  console.log("       DRAMA URL AUDIT");
  console.log("==================================\n");

  console.log("Fetching dramas...");

  const dramaResponse = await fetchJson(
    `${BASE_URL}/dramas`
  );

  const dramas = findDramaList(dramaResponse);

  console.log(`Found ${dramas.length} dramas.\n`);

  let totalEpisodes = 0;
  let oldUrlCount = 0;
  let newUrlCount = 0;
  let missingUrlCount = 0;

  const oldUrls = [];

  for (const drama of dramas) {
    const dramaId =
      drama.drama_id ??
      drama.dramaId ??
      drama.id;

    if (dramaId == null) {
      console.log("[SKIP] Drama ID missing:", drama);
      continue;
    }

    console.log(`Checking Drama ID: ${dramaId}`);

    try {
      const episodeResponse = await fetchJson(
        `${BASE_URL}/dramas/${encodeURIComponent(dramaId)}/episodes`
      );

      const episodes = findEpisodes(episodeResponse);

      console.log(`  Episodes found: ${episodes.length}`);

      for (const episode of episodes) {
        totalEpisodes++;

        const playUrl = getPlayUrl(episode);

        const episodeId =
          episode.episode_id ??
          episode.episodeId ??
          episode.id ??
          "Unknown";

        if (!playUrl) {
          missingUrlCount++;

          console.log(
            `  [MISSING] Episode ${episodeId}: No play URL`
          );

          continue;
        }

        if (isOldUrl(playUrl)) {
          oldUrlCount++;

          const result = {
            dramaId,
            episodeId,
            playUrl,
          };

          oldUrls.push(result);

          console.log(
            `  [OLD URL] Episode ${episodeId}`
          );

          console.log(`  ${playUrl}`);
        } else if (playUrl.includes(NEW_HOST)) {
          newUrlCount++;

          console.log(
            `  [OK] Episode ${episodeId}: New CDN`
          );
        } else {
          console.log(
            `  [OTHER] Episode ${episodeId}: ${playUrl}`
          );
        }
      }

    } catch (error) {
      console.error(
        `  [ERROR] Drama ${dramaId}:`,
        error.message
      );
    }

    console.log("");
  }

  console.log("\n==================================");
  console.log("             SUMMARY");
  console.log("==================================");

  console.log(`Total episodes checked: ${totalEpisodes}`);
  console.log(`Old CDN URLs:           ${oldUrlCount}`);
  console.log(`New CDN URLs:           ${newUrlCount}`);
  console.log(`Missing play URLs:      ${missingUrlCount}`);
  console.log(`Old URLs found:         ${oldUrls.length}`);

  if (oldUrls.length > 0) {
    console.log("\nOLD URL DETAILS:\n");

    console.table(oldUrls);
  } else {
    console.log("\nNo old CDN URLs found!");
  }

  console.log("\n==================================");
}

main().catch((error) => {
  console.error("\nFATAL ERROR:", error);
  process.exitCode = 1;
});
