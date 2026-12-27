# Media links and pull zones

- **The database stores Backblaze links only**: `https://f005.backblazeb2.com/file/<bucket>/<file>`.
  Uploads save that form, and a pull zone link pasted into a form is converted when it's saved.
- **The pull zone is added when the API answers** (`getUrlSigner` in `lib/b2.ts`). Set it on
  Admin -> Storage & B2 Keys: one per folder (Dramas, Reels), or the default for both. Order used:
  the folder's own, the default, `B2_DRAMAS_PUBLIC_URL` / `B2_REELS_PUBLIC_URL`, `B2_PUBLIC_URL`,
  then the built-in one.
- **Payout receipts never use a pull zone**; they always open through signed Backblaze links.

## Changing the pull zone
1. Create the new zone in Bunny with the same Backblaze origin and access settings as the old one.
2. Save its address on Admin -> Storage & B2 Keys.
3. Press the storage check on the Dramas and Reels cards. Its "Signed link" step downloads a test
   file through the new zone.
4. Keep the old zone for a week: the app may still hold links to it. API answers cached by Vercel
   can show the old zone for a few minutes.

## Older rows
Links saved with a pull zone address still work, whichever zone it was. "Convert to Backblaze links"
on the same page rewrites them once. It changes only the link columns, never a file.
