import { bytesToBase64 } from "@shared/lib/base64";
import { toErrorMessage } from "@shared/lib/error-utils";
import { logWorkerEventArgs } from "./structured-log";
import { readResponseTextBoundedWithSignal } from "./response-body";
import { SITE_ORIGIN } from "@shared/lib/runtime-origins";
import { fetchDigestMapPng } from "./digest-safety-map";
import { buildTweetText } from "./twitter-digest-text";

export { buildTweetText } from "./twitter-digest-text";

export interface TwitterCreds {
  apiKey: string;
  apiSecret: string;
  accessToken: string;
  accessTokenSecret: string;
}

export class TwitterPostError extends Error {
  readonly twitterDeliveryFailureKind: "definitive_failure" | "retryable_failure" | "execution_unknown";
  readonly statusCode: number | null;

  constructor(
    message: string,
    failureKind: "definitive_failure" | "retryable_failure" | "execution_unknown",
    statusCode: number | null = null,
  ) {
    super(message);
    this.name = "TwitterPostError";
    this.twitterDeliveryFailureKind = failureKind;
    this.statusCode = statusCode;
  }
}


/** RFC 3986 percent-encode (stricter than encodeURIComponent for OAuth). */
function encode(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * Build and return an OAuth 1.0a Authorization header for a given request.
 * Uses crypto.subtle (available in Cloudflare Workers) for HMAC-SHA1.
 */
async function buildOAuthHeader(method: string, url: string, creds: TwitterCreds): Promise<string> {
  const oauthParams: Record<string, string> = {
    oauth_consumer_key: creds.apiKey,
    oauth_nonce: crypto.randomUUID().replace(/-/g, ""),
    oauth_signature_method: "HMAC-SHA1",
    oauth_timestamp: String(Math.floor(Date.now() / 1000)),
    oauth_token: creds.accessToken,
    oauth_version: "1.0",
  };

  // Signature base string: sorted, encoded key=value pairs
  const paramString = Object.keys(oauthParams)
    .sort()
    .map((k) => `${encode(k)}=${encode(oauthParams[k])}`)
    .join("&");

  const baseString = [method.toUpperCase(), encode(url), encode(paramString)].join("&");
  const signingKey = `${encode(creds.apiSecret)}&${encode(creds.accessTokenSecret)}`;

  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(signingKey),
    { name: "HMAC", hash: "SHA-1" },
    false,
    ["sign"],
  );
  const sigBytes = await crypto.subtle.sign("HMAC", cryptoKey, new TextEncoder().encode(baseString));
  oauthParams.oauth_signature = bytesToBase64(new Uint8Array(sigBytes));

  return (
    "OAuth " +
    Object.keys(oauthParams)
      .sort()
      .map((k) => `${encode(k)}="${encode(oauthParams[k])}"`)
      .join(", ")
  );
}

/** Post a single tweet using OAuth 1.0a. Throws with delivery ambiguity attached on API error. */
async function postTweet(text: string, creds: TwitterCreds, signal?: AbortSignal, mediaId?: string, replyTo?: string): Promise<string> {
  const url = "https://api.twitter.com/2/tweets";
  let authHeader: string;
  try {
    authHeader = await buildOAuthHeader("POST", url, creds);
  } catch (error) {
    throw new TwitterPostError(`Twitter request signing failed before send: ${toErrorMessage(error)}`, "definitive_failure");
  }

  if (signal?.aborted) throw new TwitterPostError("Twitter request aborted before send", "retryable_failure");
  const requestSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000);
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: authHeader,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        text,
        ...(replyTo ? { reply: { in_reply_to_tweet_id: replyTo } } : {}),
        ...(mediaId ? { media: { media_ids: [mediaId] } } : {}),
      }),
      signal: requestSignal,
    });
  } catch (error) {
    throw new TwitterPostError(`Twitter tweet request failed with an unknown execution outcome: ${toErrorMessage(error)}`, "execution_unknown");
  }

  let body: string;
  try {
    body = await readResponseTextBoundedWithSignal(res, 16_384, requestSignal);
  } catch (error) {
    throw new TwitterPostError(`Twitter API ${res.status} response could not be read: ${toErrorMessage(error)}`, "execution_unknown", res.status);
  }

  if (!res.ok) {
    const clearRejection = res.status >= 400
      && res.status < 500
      && res.status !== 429
      && body.trim().length > 0;
    throw new TwitterPostError(
      `Twitter API ${res.status}: ${body.slice(0, 300) || "empty response"}`,
      res.status === 429
        ? "retryable_failure"
        : clearRejection ? "definitive_failure" : "execution_unknown",
      res.status,
    );
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(body);
  } catch (error) {
    throw new TwitterPostError(`Twitter accepted the request but returned invalid JSON: ${toErrorMessage(error)}`, "execution_unknown", res.status);
  }
  const tweetId = (decoded as { data?: { id?: unknown } })?.data?.id;
  if (typeof tweetId !== "string" || tweetId.length === 0) {
    throw new TwitterPostError("Twitter accepted the request but omitted the tweet id", "execution_unknown", res.status);
  }
  return tweetId;
}

const TWITTER_MEDIA_UPLOAD_URL = "https://upload.twitter.com/1.1/media/upload.json";

async function uploadTweetImage(imageUrl: string, creds: TwitterCreds, signal?: AbortSignal): Promise<string> {
  const imageBytes = await fetchDigestMapPng(imageUrl, signal);
  const authHeader = await buildOAuthHeader("POST", TWITTER_MEDIA_UPLOAD_URL, creds);
  const body = new FormData();
  body.append("media", new Blob([imageBytes], { type: "image/png" }), "pharos-safety-score-map.png");
  body.append("media_category", "tweet_image");
  const uploadSignal = signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000);
  const response = await fetch(TWITTER_MEDIA_UPLOAD_URL, {
    method: "POST",
    headers: { Authorization: authHeader },
    body,
    signal: uploadSignal,
  });
  const raw = await readResponseTextBoundedWithSignal(response, 16_384, uploadSignal);
  if (!response.ok) throw new Error(`Twitter media API ${response.status}: ${raw.slice(0, 300)}`);
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    throw new Error("Twitter media API returned invalid JSON");
  }
  const mediaId = (decoded as { media_id_string?: unknown })?.media_id_string;
  if (typeof mediaId !== "string" || !/^\d+$/.test(mediaId)) {
    throw new Error("Twitter media API response omitted media_id_string");
  }
  return mediaId;
}

/**
 * Build tweet text from digest and post it.
 * The caller is responsible for catching errors.
 *
 * A mapped edition is all-or-nothing: when `imageUrl` is set, a media upload
 * failure aborts the tweet (after one bounded retry) instead of degrading to a
 * text-only post — the digest delivery contract requires the Safety Score map.
 */
export async function postDigestTweet(
  digestTitle: string,
  digestText: string,
  creds: TwitterCreds,
  editionNumber?: number | null,
  imageUrl?: string | null,
  mapHook?: string | null,
  digestMetadata?: unknown,
  signal?: AbortSignal,
): Promise<{ tweetId: string; mediaAttached: boolean }> {
  let mediaId: string | undefined;
  if (imageUrl) {
    try {
      mediaId = await uploadTweetImage(imageUrl, creds, signal);
    } catch (error) {
      if (signal?.aborted) throw new TwitterPostError("Map upload cancelled before tweet", "retryable_failure");
      logWorkerEventArgs("lib", "warn", `[twitter] Safety map upload failed, retrying once: ${toErrorMessage(error)}`);
      try {
        mediaId = await uploadTweetImage(imageUrl, creds, signal);
      } catch (retryError) {
        // No tweet was attempted, so this abort is a known non-post: tag it
        // definitive so the delivery ledger keeps the bounded retry path open
        // instead of freezing the day in execution_unknown.
        throw new TwitterPostError(
          `Safety map upload failed; mapped digest tweet aborted: ${toErrorMessage(retryError)}`,
          signal?.aborted ? "retryable_failure" : "definitive_failure",
          null,
        );
      }
    }
  }
  const tweetText = buildTweetText(
    digestTitle,
    digestText,
    editionNumber,
    mediaId ? mapHook : null,
    digestMetadata,
  );
  const tweetId = await postTweet(tweetText, creds, signal, mediaId);
  logWorkerEventArgs("lib", "info", `[twitter] Posted digest tweet (${tweetText.length} chars${mediaId ? ", safety map attached" : ""})`);
  return { tweetId, mediaAttached: Boolean(mediaId) };
}

/** Only invoked after durable main-post acceptance. The reply has no retry path. */
export async function postDigestLinkReply(
  creds: TwitterCreds,
  tweetId: string,
  slug: string,
  signal?: AbortSignal,
): Promise<void> {
  await postTweet(`Full breakdown & interactive data: ${SITE_ORIGIN}/digest/${slug}/`, creds, signal, undefined, tweetId);
}
