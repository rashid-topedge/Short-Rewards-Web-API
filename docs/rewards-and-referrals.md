# Rewards and referrals (admin)

All coin amounts live in the database (`admin_config.reward_config`) and are edited on
**Admin → Rewards**. Each server keeps them in memory for 30 seconds, so a change reaches
every claim within a minute; no redeploy or app update. Each transaction records what was
actually paid, so changing an amount never changes past rewards. Every save is logged in
the Activity log with old → new values. Until the page is first saved, the amounts are the
previous built-in ones (50 welcome, 10/20/30/50/70/100/200 streak, 25 per ad, 15 per
episode, 5 per reel) and the daily limits from Settings.

## Reels by length
- A reel pays the first tier its length fits in (default 30s: 3, 60s: 5, 90s: 8, 120s: 10,
  longer: 10, unknown length: 5). Length comes from the reel record, never from the app;
  reels without a length show "Length?" on the Reels page.
- **Watch-time check** stops instant claims on long reels: the app gets a signed token when a
  reel starts (`/api/user/reward/reel/start`) and the claim only pays after the minimum share
  of the reel's length has passed. Modes:
  - *Off*: pay by length immediately.
  - *On for updated apps* (default): with a token, pay by length after the minimum; without
    one (older app builds), pay the "older app versions" amount (default 5, today's amount).
  - *Required*: claims without a token are refused. Switch to this once everyone has the update.

## Referrals
- Every user gets a 7-character code. A new user can enter one within N days (default 7) of
  creating their account; once only, not their own, not someone they invited.
- When the new user qualifies (default: linked Google **and** earned rewards for 5 reels), the
  referral is valid and **both** get the per-referral reward: the inviter (default 100) and the
  new user (default 50). The per-inviter daily (default 10) and lifetime (default 500) limits
  apply to these per-referral rewards; referrals over a limit wait.
- **Milestones are an extra bonus for the inviter**, on top of the per-referral reward (initial
  thresholds: 100 and 200 valid referrals). Coin values default to 0/TBD; no milestone coins are
  issued until an admin configures the amount. Valid referrals are counted by the server once the
  Google-link and earned-reel requirements pass, even when a per-referral reward is waiting on a
  limit.
- Qualification, the valid count, any milestone award, the balance change, and the coin-ledger
  entry are committed atomically. A unique inviter/milestone record prevents duplicate awards.
  Milestones are automatic; clients cannot claim or set counts.
- Adding a milestone does not back-pay users who already reached it. They are marked historical.
  An admin can explicitly grant a configured historical milestone from Admin → Referrals; the
  grant is recorded in the activity log and can happen only once.
- Referrals that qualified while the per-referral inviter reward was switched off (milestones-only
  version) are not back-paid.
- **Admin → Referrals** lists them (waiting / paid / rejected), shows top inviters, and lets
  you force-qualify a waiting referral or reject it before it qualifies. Top inviters show their
  milestone state and allow an admin to grant a historical milestone.

## Creator rewards (Admin → Creator Rewards)
Admin and lead moderators only (moderators can't open the page or its API).
- App users who opt in as creators upload videos; the admin or a lead moderator approves each one on **Community
  Uploads**. When creator rewards are **on**, approval pays the creator **once**, by the video's
  length, using the length table on this page (a video pays the first row its length fits in;
  longer than the last row pays the "longer" amount). Ledger type `CREATOR_UPLOAD`.
- **Length:** read from the stored file when it's an MP4/MOV (a few small range requests, works
  on Vercel); otherwise (e.g. WebM) the length the app reported is used, and the payment is
  marked "length from the app". The published reel gets the same length, so viewers' reel
  rewards use it too.
- **Coins per creator per day** (0 = no limit): over the limit the video is still published but
  pays less or nothing (marked "daily limit reached").
- **No clawback:** coins stay if the video is taken down later. Videos approved while creator
  rewards are off are never paid later.
- Starts **off**, with every amount at 0.
- **Upload limits** on the same page: uploads per creator per day (default 3), waiting for review
  at once (5), longest video (180 s), largest file (200 MB). They apply to new uploads within a
  minute.
- The page lists recent payments with totals for today and this month (app timezone). Every
  change is recorded in the Activity log; approvals record the coins paid.
