import { NextResponse } from "next/server";

/** HTTP status + friendly message for each upload/creator error code the app may see. */
const ERRORS: Record<string, [number, string]> = {
  FEATURE_DISABLED: [403, "Video uploads aren't available yet."],
  GOOGLE_LINK_REQUIRED: [403, "Link a Google account to upload videos."],
  AGE_CONFIRMATION_REQUIRED: [400, "You must be 18 or older to upload videos."],
  GUIDELINES_OUTDATED: [409, "Please read and accept the latest Community Guidelines."],
  INVALID_DISPLAY_NAME: [400, "Creator names are 2–30 letters, numbers, spaces, dots, dashes or underscores."],
  CREATOR_BANNED: [403, "Your account can no longer upload videos."],
  CREATOR_SUSPENDED: [403, "Uploading is paused for your account for now."],
  NOT_OPTED_IN: [403, "Turn on creator uploads in Settings first."],
  INVALID_TITLE: [400, "Add a title of 2–80 characters."],
  INVALID_DESCRIPTION: [400, "The description can be up to 500 characters."],
  UNSUPPORTED_TYPE: [400, "Only MP4 and WebM videos can be uploaded."],
  FILE_TOO_LARGE: [400, "That video is too large."],
  INVALID_DURATION: [400, "That video is too short or too long."],
  DAILY_LIMIT: [429, "You've reached today's upload limit. Try again tomorrow."],
  TOO_MANY_PENDING: [429, "You have several videos waiting for review. Try again once they're reviewed."],
  NOT_FOUND: [404, "Upload not found."],
  NOT_UPLOADING: [409, "This upload was already completed."],
  FILE_NOT_RECEIVED: [409, "The video hasn't finished uploading."],
  UPLOAD_EXPIRED: [410, "This upload took too long and expired. Please upload the video again."],
  INVALID_REASON: [400, "Choose a reason."],
  REEL_NOT_FOUND: [404, "Video not found."],
  NOT_COMMUNITY_REEL: [400, "Only community uploads can be blocked by creator."],
  CANNOT_BLOCK_SELF: [400, "You can't block yourself."],
};

export function uploadError(code: string): NextResponse {
  const [status, message] = ERRORS[code] ?? [400, "Request failed."];
  return NextResponse.json({ error: message, code }, { status });
}
