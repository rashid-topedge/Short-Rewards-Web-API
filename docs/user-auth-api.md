# User authentication API (Android app)

Accounts start **anonymous** on first launch and can later be **linked to a Google
account**, which lets the user get the same account back after reinstalling or on a
new phone. Don't use the advertising ID for accounts (Play policy forbids linking it
to accounts/PII, and users can reset or delete it).

## Tokens

| Token | Lifetime | Where to keep it | Used for |
|---|---|---|---|
| `accessToken` (JWT) | 30 min | memory / EncryptedSharedPreferences | `Authorization: Bearer <accessToken>` on every request |
| `refreshToken` (`rt_…`) | 180 days, rotates on every use | EncryptedSharedPreferences | getting a new token pair |

Every refresh returns a **new** refresh token, and the old one stops working.
Always save the new one. Run only one refresh at a time per device.

## Flows

### First launch (no saved tokens)
```
POST /api/user/sync
{ "requestToken": true }                       // new account
{ "requestToken": true, "userId": "<old id>" } // existing installs keeping their pre-auth account (works once)
→ 200 { ...profile, accessToken, accessTokenExpiresIn, refreshToken, refreshTokenExpiresIn }
→ 409 ACCOUNT_ALREADY_CLAIMED   // that old userId already has a token: use Google sign-in to recover it
→ 429 TOO_MANY_ACCOUNTS         // too many new accounts from one network this hour (Retry-After header)
```

### Every API call
Send `Authorization: Bearer <accessToken>`. If the response is
`401 { "code": "TOKEN_EXPIRED" }`, refresh and retry the call once.

### Refresh
```
POST /api/user/refresh
{ "refreshToken": "rt_..." }
→ 200 { accessToken, accessTokenExpiresIn, refreshToken, refreshTokenExpiresIn }
→ 401 REFRESH_INVALID | REFRESH_EXPIRED | REFRESH_REVOKED | REFRESH_REUSED   // sign in again
```

### Link Google (e.g. "Back up your account" button)
Use Credential Manager → Sign in with Google, passing the **Web** client ID as
`serverClientId`, and send the resulting ID token:
```
POST /api/user/link-google        Authorization: Bearer <accessToken>
{ "idToken": "<Google ID token>" }
→ 200 { ...profile, googleLinked: true, googleEmail, linked: true }
→ 409 GOOGLE_ACCOUNT_IN_USE    // that Google account already has an app account.
                                // Offer: "Switch to that account? This guest account's coins stay behind."
                                // If yes → call login-google with the same idToken.
→ 409 ACCOUNT_ALREADY_LINKED   // this account is linked to a different Google account
→ 401 GOOGLE_TOKEN_INVALID
```

### Firebase sign-in (guest and Google)
```
POST /api/user/firebase-session
{ "firebaseIdToken": "<Firebase ID token>", "userId": "<Firebase UID>", "legacyUserId"?: "<pre-auth id>" }
→ 200 { ...profile, accessToken, refreshToken, ..., created }
```
- **The Google account decides.** If the token carries a Google account that already has an app
  account, that account is returned, even if the phone was using a guest account or the Firebase
  user was deleted and re-created. The app should then show that account's coins.
- The guest account the phone was using is left as it is (coins are **not** moved over). Before
  linking Google on a guest with earned coins, warn: "You'll switch to your Google account."
- Each switch is recorded in the admin activity log (`user.signin_recovered`).
- `409 GOOGLE_ACCOUNT_IN_USE` is no longer returned by this endpoint.

### Sign in with Google (reinstall, new phone, or switching accounts)
```
POST /api/user/login-google
{ "idToken": "<Google ID token>" }
→ 200 { ...profile, accessToken, refreshToken, ..., created }   // created=true → brand-new account
```

### Log out
```
POST /api/user/logout
{ "refreshToken": "rt_..." }
→ 200   // then delete both tokens on the device
```

### Redeem
If the server has `REDEEM_REQUIRE_GOOGLE=true`, unlinked accounts get
`403 { "code": "GOOGLE_LINK_REQUIRED" }` from `POST /api/user/redeem`: prompt the user
to link Google first. `profile.googleLinked` tells you in advance.

## Claiming rewards and check-ins (duplicate protection)

The server refuses a second claim on its own, from any device on the account:

| Endpoint | Pays at most once per |
|---|---|
| `POST /api/user/checkin` | user per day (Pakistan time) |
| `POST /api/user/reward/episode` `{dramaId, ep}` | user per episode |
| `POST /api/user/reward/reel` `{reelId}` | user per reel |
| `POST /api/user/reward/ad` `{adType}` | user per claim ID (one ID per ad view) |

**Claim ID.** For every claim, generate a random UUID once and send it as the
`Idempotency-Key` header (or `claimId` in the body). Save it with the pending
claim and **reuse the same ID when retrying** (timeout, no network, app killed).
If the server already processed it, you get the original answer back with
`replayed: true`: no double payment, and no false error. Use a new ID for each
new claim (each check-in tap, each ad view, each episode or reel).

| Response | Meaning | What the app should do |
|---|---|---|
| `200` | Granted (or `replayed: true`) | Show `coinsEarned`, set balance to `newCoinsBalance`, clear the pending claim |
| `409 ALREADY_CLAIMED` | Already paid earlier, e.g. on another device | Not an error: mark it claimed, update balance from `newCoinsBalance` / `user`, clear the pending claim |
| `429 DAILY_LIMIT` / `COOLDOWN` | Over today's limit / too soon (`Retry-After` header) | Show the message; nothing was paid. For COOLDOWN you may retry after the wait with the same ID |
| `422 CLAIM_ID_REUSED` | That ID was used for a different claim | Bug in the app: generate a new ID |
| `400 CLAIM_ID_REQUIRED` | Ad claim without an ID (server has `REQUIRE_AD_CLAIM_ID=true`) | Send an ID |
| `401 TOKEN_EXPIRED` | Access token expired | Refresh, then retry **with the same claim ID** |
| `5xx` / network error | Unknown whether it was granted | Retry later with the **same** claim ID |

Every one of these bodies includes `newCoinsBalance` and `user`, so the balance
on screen can always be updated from the response.

## Coin history and lighter responses

Check-in, rewards (`/api/user/reward/ad|episode|reel`) and redeem return the
user's profile. By default it includes the 30 most recent transactions. Add
`?lite=1` to skip them (saves a database query per reward), and load history
only on the wallet screen. The same works for the profile itself:
`POST /api/user/sync?lite=1` (or `{ "lite": true }` in the body) returns the profile with
`transactions: []`; use it on app start and pull-to-refresh.

```
GET /api/user/transactions?limit=30            Authorization: Bearer <accessToken>
→ 200 { items: [ { id, type, amount, description, createdAt } ], nextCursor }
GET /api/user/transactions?limit=30&cursor=<nextCursor>   // next page; nextCursor is null on the last page
```

## Delete account

Google Play requires an in-app way to delete the account, and a web link for the Play Console.

```
POST   /api/user/account/delete   { "confirm": true }    Authorization: Bearer <accessToken>
→ 200 { success, message, deletionRequestedAt, deletionDueAt }
→ 409 PAYOUT_PENDING              // a payout is waiting: try again once it's paid or rejected
GET    /api/user/account/delete   → { deletionRequestedAt, deletionDueAt }   (null = not requested)
DELETE /api/user/account/delete   → keeps the account (cancels the request)
```
- After the request the account is **signed out on every device** (refresh tokens revoked) and is
  deleted for good 7 days later (`deletionDueAt`, ms). The app should sign out locally right away.
- If the user signs in again before then, the profile has `deletionDueAt` set: show
  "Your account will be deleted on …" with a **Keep my account** button that calls `DELETE`.
  Signing in alone does not cancel it.
- While a deletion is scheduled, `POST /api/user/redeem` returns `409 ACCOUNT_DELETION_PENDING`.
- Deleted: the account, coins, coin history, streak, rewards, likes, referral details, Google
  link, sessions and unpaid payout requests. Paid payouts are kept for accounting (amount, date,
  receipt) with the name and account number removed.
- Web: **/delete-account** (put this link in Play Console → App content → Data safety → Delete
  account URL). The person signs in with Google; only accounts that linked Google can be found
  there. It calls `POST /api/user/account/delete-web { idToken, action: "status"|"request"|"cancel" }`.
- The deletion runs daily at 03:17 PKT (`/api/cron/purge-accounts`, set in `vercel.json`).

## Error format
All auth errors are `{ "error": "<human message>", "code": "<CODE>" }`.

## Server configuration
- `USER_TOKEN_SECRET`: at least 32 random characters.
- `GOOGLE_OAUTH_CLIENT_IDS`: the Web client ID (comma-separate several if needed).
- `USER_AUTH_ALLOW_LEGACY=true` during the app rollout; set it to `false` once all users are on the new version.
- `REDEEM_REQUIRE_GOOGLE`: optional, `false` by default.
- `CRON_SECRET`: at least 16 random characters. Vercel Cron sends it to the daily
  account-deletion job (`vercel.json`); without it the job refuses to run.
- `SIGNUP_LIMIT_PER_HOUR`: new anonymous accounts allowed per IP per hour (default 30, `0` = off).
  Mobile networks share IPs, so don't set it too low.

## Reward amounts (set by admin)

Amounts can change at any time (admin → Rewards), so don't hard-code them:

```
GET /api/user/rewards/config        (no sign-in; cache up to 60 s)
→ 200 { signupBonus, checkIn: { streak: [..], cycleDays }, ad: { coins, maxPerDay, cooldownSeconds },
        episode: { coins }, reel: { tiers: [{ upToSeconds, coins }], longerThanLastTier, unknownLength,
        maxPerDay, watchTokenMode, minWatchPercent },
        referral: { enabled, referrerCoins, milestones: [{ id, referralCount, coins }],
        refereeCoins, applyWithinDays, qualify: { requireGoogleLink, minReelsWatched } } }
```
Every reward response still says what was actually paid (`coinsEarned`); show that.

## Reels pay by length (watch sessions)

1. When a reel starts playing:
   ```
   POST /api/user/reward/reel/start   { reelId }         Authorization: Bearer <accessToken>
   → 200 { watchToken, coins, durationSeconds, minWatchSeconds, alreadyClaimed }
   → 404 REEL_NOT_FOUND
   ```
   Show "+{coins}" (skip if `alreadyClaimed`). Keep `watchToken` with the reel.
2. Once at least `minWatchSeconds` have passed (e.g. when the reel finishes):
   ```
   POST /api/user/reward/reel?lite=1  { reelId, watchToken }   + Idempotency-Key
   → 200 { coinsEarned, newCoinsBalance, reelSeconds, ... }
   → 425 TOO_EARLY (Retry-After: seconds)   // claimed before minWatchSeconds; nothing used up, retry later
   → 400 INVALID_WATCH_TOKEN                // token for another reel/user, or older than 6 h: call /start again
   → 400 WATCH_TOKEN_REQUIRED               // admin requires watch tokens and none was sent
   → 409 ALREADY_CLAIMED, 429 DAILY_LIMIT, 404 REEL_NOT_FOUND
   ```
   Measure the wait from when `/start` answered; pausing doesn't need special handling (the
   server only checks that enough time has passed). Older app builds that send no token are
   paid the admin's "older app versions" amount until the admin switches the check to Required.

## Referrals

```
GET /api/user/referral                                Authorization: Bearer <accessToken>
→ 200 { code, shareLink, enabled, referrerCoins, refereeCoins, validReferralCount,
        nextMilestone: { id, referralCount, coins, remaining, status: "upcoming"|"unconfigured" }|null,
        milestones: [{ id, referralCount, coins, remaining,
                       status: "upcoming"|"unconfigured"|"awarded"|"historical", awardedAt }],
        invited: { total, pending, rewarded, rejected }, coinsEarned,
        myReferral: { status: "none"|"pending"|"rewarded"|"rejected", canApply, applyUntil,
                      requirements: { googleLinked, reelsWatched, reelsNeeded } } }

POST /api/user/referral/apply   { code }               Authorization: Bearer <accessToken>
→ 200 { status: "pending"|"rewarded", refereeCoins, referral, user }
→ 404 INVALID_CODE, 409 ALREADY_REFERRED, 403 TOO_LATE | REFERRALS_DISABLED, 400 SELF_REFERRAL | CIRCULAR
```
- Show the "Enter a friend's code" field only while `myReferral.canApply` is true. Codes are 7
  characters; case, spaces and dashes are ignored.
- A referral is valid once the new user links Google and earns rewards for the configured number of
  reels. Then **both** are paid the per-referral reward: the inviter `referrerCoins`, the new user
  `refereeCoins`. The response to the claim completing the requirement has `referralBonus`
  (new-user coins) and the message mentions it. The per-inviter daily and lifetime limits apply to
  these per-referral rewards; a referral over a limit waits (daily) and is paid later.
- **Milestones are extra.** The inviter's valid count is server-maintained and advances once the
  requirements pass, even if the per-referral reward is waiting on a limit. When it reaches a
  milestone, that milestone's coins are credited on top, automatically and once, in the same
  database transaction. Show "next bonus at {nextMilestone.referralCount} (+{coins})". A 0-coin milestone is TBD and never
  pays; reaching it before configuration marks it historical. Newly added milestones below the
  current count are also historical unless an admin explicitly grants them.
- Inviter rewards (per referral and milestone) use ledger type `REFERRAL_REFERRER`; new-user
  rewards use `REFERRAL_REFEREE`. `coinsEarned` in the summary includes both inviter kinds.
- Admins can grant a configured historical milestone with
  `POST /api/admin/referrals/{referrerId}/milestones/{milestoneId} { note? }`. The user must have
  reached the threshold; a zero/TBD reward cannot be granted. A grant is one-time and activity-logged.
- Optional: pass the code through the Play Install Referrer (`shareLink`) and call `/apply`
  automatically on first launch.

## Reel feed: new reels first

```
GET /api/reels?sort=newest|trending|random&limit=10[&cursor=…][&dramaId=…]
Authorization: Bearer <accessToken>    (optional)
```
- **Signed in:** reels the user hasn't earned coins for come first (in the chosen sort), then the
  ones they have (newest first), so every reel still appears exactly once. Each item has
  `rewardClaimed` (true = already paid) and the response has `personalized: true`.
- **Not signed in:** the normal feed, as before.
- Every item has `rewardCoins`: what that reel pays by length (with a watch token).
- Signed in, every item also has `liked` (this user has liked it).
- Always pass `nextCursor` back unchanged (it now looks like `n:…` / `s:…`); stop when it's `null`.
  `sort=random` still returns `"random"` as the cursor: just ask again for more.
- An expired token gets `401 TOKEN_EXPIRED` here too: refresh and retry. Add `personal=0` to get the
  plain feed while signed in.
- Responses are per user: don't cache them in a shared cache.
- "Seen" means "earned coins for". A reel watched without a claim (e.g. after the daily limit)
  stays in the new part, so it can still pay later.

## Reel detail, views and likes

```
GET  /api/reels/{reelId}                       Authorization: Bearer <accessToken>   (optional)
→ { ...reel, rewardCoins }                     + rewardClaimed, liked when signed in
POST /api/reels/{reelId}  { "action": "view" }                → counts a view (send when the reel plays;
                                                                   GET never counts one)
POST /api/reels/{reelId}  { "action": "like" | "unlike" }     Authorization: Bearer <accessToken>
→ { success, reelId, liked, likeCount }
```
- With a token a like counts **once per user**: liking again or unliking a reel that isn't liked
  changes nothing, and the like is kept across reinstalls (it's tied to the account). Use the
  returned `likeCount` / `liked` to update the UI.
- Without a token (old app builds) like/unlike still just moves the count; send the token.
- 404 when the reel doesn't exist or isn't published.

## Multi-part reels (long videos split into 3-minute parts)

When the admin uploads a video longer than 3 minutes, the console can cut it into ~3-minute parts.
Each part is a normal reel (own `reelId`, own reward, titled e.g. "Title (Part 2/3)") with a `part`
field linking it to the others:

```json
"part": { "group": "pg_44d3b3aa82f35d0596", "number": 2, "count": 3 }
```

- Reels without `part` are single videos (the field is absent).
- To show "Next part" / "All parts", fetch the group (published parts only, in order, same item
  shape as the feed, including `rewardCoins`):

  ```
  GET /api/reels?partGroup=pg_44d3b3aa82f35d0596
  → { "items": [ { "reelId": 501, "part": { "number": 1, ... } }, ... ] }
  ```
- A part can be unpublished or deleted on its own, so `items` can have gaps (e.g. parts 1 and 3).
  Use `part.number` for labels and the list order for "next".

## Dramas and episodes

All dramas and episodes are now your own uploads (no scraped data). Covers, videos and
thumbnails are in a private bucket, so every link in these responses is **signed**: use it as
given, don't build URLs yourself, and don't keep links longer than a day (fetch again instead).

```
GET /api/dramas?limit=24[&q=…][&tag=…][&cursor=…]
                                              → { items: [ { dramaId, slug, title, cover, playCount,
                                                  episodeCount, latestEpisodeLabel, tags } ], nextCursor }
    tags: always an array (same as the detail endpoint), [] when the drama has none.
    tag:  optional, only dramas with that tag (case-insensitive); works with q and cursor.
GET /api/dramas/{dramaId}                     → { dramaId, slug, title, cover, synopsis, tags, playCount,
                                                  likeCount, episodeCount, latestEpisodeLabel }
GET /api/dramas/{dramaId}/episodes            → { dramaId, episodes: [ { ep, title, playUrl, thumbnailUrl,
                                                  durationSeconds, viewCount, isPublished, rewardCoins } ] }
    Authorization: Bearer <accessToken> (optional) → each episode also has rewardClaimed
POST /api/dramas/{dramaId}/view               → { success, counted, playCount }
POST /api/dramas/{dramaId}/episodes/{ep} { action: "view" } → { success, message, counted, viewCount }
POST /api/dramas/{dramaId} { action: "view" }   (legacy, same as /view) → { success, message, counted, playCount }
    Headers for view calls: Authorization: Bearer <accessToken> (optional), X-Device-Id: <stable id> (send always)
```
- **GETs never change counts.** Fetching a drama, its episodes or a reel (for prefetching, filling
  in covers or tags, the Reels feed, the player) is free.
- Send `POST /api/dramas/{dramaId}/view` **once** when the user opens the drama's detail screen (or
  starts playback when they skip it), and the episode view action when an episode starts playing.
- A view counts at most **once per viewer per drama (or per episode) per 30 minutes**. The viewer is
  the signed-in user, else the `X-Device-Id` header (8–128 chars of `A-Z a-z 0-9 . _ : -`), else IP +
  user agent. Repeats return `counted: false` with the current count; that's not an error.
- Send the token on the episode list so you can show "earned" / "+15 coins" per episode.
- Signed-out drama-list responses are cached by the CDN for up to a minute, so newly published drama
  metadata can take a minute to appear for signed-out viewers.
- Only published dramas, and only published episodes, are returned.
- New per-episode fields: `title` (may be null: show "Episode {ep}"), `thumbnailUrl` (may be null),
  `durationSeconds` (may be null).
- Drama IDs of new dramas never reuse old ones, so episode rewards
  (`POST /api/user/reward/episode {dramaId, ep}`) keep working as before.

## Keeping server costs down (caching)

Vercel's CDN can answer a repeated request without running the backend, but **never for a
request that carries an `Authorization` header**. So:

- **Don't send the token** on `GET /api/dramas` (list/search/tag) or `GET /api/user/rewards/config`:
  they are the same for everyone and are cached for 60 s.
- `GET /api/dramas/{id}`, `/episodes` and `GET /api/reels/{id}` are cached (60 s) **only without a
  token**. Send the token only where you need the per-user fields (`liked`, `rewardClaimed`), e.g.
  on the detail screen; background fetches for covers, tags or prefetching can go without it.
- `GET /api/reels` without a token (newest/trending/search, not `random`) is cached for 30 s.
- Avoid polling and repeated identical calls; cache responses in the app (signed media links stay
  valid for 7 days).

## Creator rewards (community uploads)

```
GET /api/user/creator     Authorization: Bearer <accessToken>
→ 200 { …, limits: { perDay, maxPending, maxSeconds, maxBytes, minSeconds, … },
        rewards: { enabled, tiers: [{ upToSeconds, coins }], longerThanLastTier, maxCoinsPerDay } }
GET /api/user/uploads     → each upload also has rewardCoins (number, or null when not paid)
```
- When `rewards.enabled`, an upload pays the creator once when it's approved and published:
  the first tier its length fits in, else `longerThanLastTier`. Show e.g. "1-minute video =
  {coins} coins once published" on the upload screen. `maxCoinsPerDay` (0 = none) caps a day.
- The server measures the length from the uploaded file (MP4), so the amount can differ from
  what the app expected; `rewardCoins` on the upload is what was actually paid.
- `limits` are set by the admin and can change: read them from this response (don't hard-code
  3 per day / 180 s / 200 MB). Errors are unchanged (`DAILY_LIMIT`, `TOO_MANY_PENDING`,
  `INVALID_DURATION`, `FILE_TOO_LARGE`).
- Coin history shows the payment with type **`CREATOR_UPLOAD`**: make sure the app accepts this
  new type before creator rewards are switched on.

## Payouts (redeem) and receipts

```
POST /api/user/redeem?lite=1  { coinsAmount, paymentMethod, accountTitle, accountNumber, bankName? }
→ 200 { success, redemption, ... }                     (coins are deducted now; refunded if rejected)
GET  /api/user/redeem                                   Authorization: Bearer <accessToken>
→ 200 { items: [ { id, coinsAmount, pkrAmount, paymentMethod, accountTitle, accountNumber, bankName,
                   status: "PENDING" | "PAID" | "REJECTED", transactionRef, receiptUrl, adminNotes,
                   createdAt, processedAt } ] }         newest first
```
- **PAID:** show `transactionRef` and the receipt picture from `receiptUrl` (always a JPG / PNG / WebP image).
  The link is signed for that one file and works for at least a day: load it as given, and fetch the list
  again rather than storing the link.
- **REJECTED:** show `adminNotes` (the reason); the coins are already back in the balance.
- **PENDING:** `receiptUrl` and `transactionRef` are `null`.

## Abuse limits (429 `RATE_LIMITED`)

Counted in the database, so they hold across all server instances. Answer: 429
`{ error, code: "RATE_LIMITED" }` with `Retry-After` (seconds); show `error` and let the user retry later.

| Endpoint | Limit |
|---|---|
| New accounts (`/sync` with `requestToken`, `/firebase-session` for a new user) | `SIGNUP_LIMIT_PER_HOUR` per network (default 30), code `TOO_MANY_ACCOUNTS` |
| `POST /api/user/login-google` | 120 per network per hour |
| `POST /api/user/link-google` | 10 per user per hour |
| `POST /api/user/referral/apply` | 10 per user per hour |
| `POST /api/user/redeem` | 5 per user per hour; account title up to 80 chars, account number 4-40 letters/digits/spaces/dashes |
| `POST /api/user/creator`, `/blocks`, `/hidden-reels`, upload complete/delete/renew | 10-200 per user per hour |
| Likes without a token (old builds) | refused unless `USER_AUTH_ALLOW_LEGACY=true`, then 60 per network per hour |

Community uploads: `sizeBytes` and `thumbnailBytes` must be the files' exact sizes and the PUT must send the
`Content-Type` from the response: both are signed into the upload link. Expired links:
`POST /api/user/uploads/{id}/renew` (unfinished uploads are kept 3 days).
