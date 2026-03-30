"use strict";

/**
 * POST /shorten
 *
 * Body: { "url": "https://example.com/very/long/path" }
 *
 * Response 201:
 *   {
 *     "shortId":    "aB3k91",
 *     "shortUrl":   "https://<api-id>.execute-api.us-east-1.amazonaws.com/Prod/aB3k91",
 *     "originalUrl": "https://example.com/very/long/path",
 *     "expiresAt":  "2025-05-01T00:00:00.000Z"
 *   }
 */

const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const { DynamoDBDocumentClient, PutCommand } = require("@aws-sdk/lib-dynamodb");
const crypto = require("crypto");

// ── DynamoDB client (reused across warm invocations) ────────────────────────
const ddbClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(ddbClient, {
  marshallOptions: { removeUndefinedValues: true },
});

// ── Constants ────────────────────────────────────────────────────────────────
const TABLE_NAME = process.env.TABLE_NAME;
const BASE_URL   = process.env.BASE_URL;
const TTL_DAYS   = parseInt(process.env.TTL_DAYS ?? "30", 10);
const ID_LENGTH  = 6;
const MAX_RETRIES = 3;

// 62-character alphabet: a-z + A-Z + 0-9
const CHARSET = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Generate a cryptographically random 6-character alphanumeric string.
 *
 * crypto.randomBytes gives us uniformly random bytes. We map each byte
 * to the charset using modulo. Because 256 % 62 = 8 (not 0) there is a
 * tiny bias toward the first 8 characters, but for a URL shortener this
 * is negligible — 62^6 ≈ 56 billion unique IDs.
 */
function generateShortId() {
  const bytes = crypto.randomBytes(ID_LENGTH);
  return Array.from(bytes)
    .map((b) => CHARSET[b % CHARSET.length])
    .join("");
}

/**
 * Validate that the given string is an absolute http/https URL.
 * Uses the WHATWG URL parser — no regex, handles edge cases correctly.
 */
function isValidUrl(candidate) {
  try {
    const { protocol } = new URL(candidate);
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Return a Unix epoch timestamp TTL_DAYS from now (seconds, as required by DynamoDB TTL).
 */
function expiryEpoch() {
  return Math.floor(Date.now() / 1000) + TTL_DAYS * 24 * 60 * 60;
}

/** Thin helper to build a consistent JSON response. */
function response(statusCode, body) {
  return {
    statusCode,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Handler
// ─────────────────────────────────────────────────────────────────────────────
exports.handler = async (event) => {
  // ── 1. Parse body ──────────────────────────────────────────────────────────
  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return response(400, { error: "Request body must be valid JSON." });
  }

  const { url } = body;

  // ── 2. Validate input ──────────────────────────────────────────────────────
  if (!url || typeof url !== "string") {
    return response(400, { error: 'Missing required field: "url".' });
  }

  const trimmedUrl = url.trim();

  if (!isValidUrl(trimmedUrl)) {
    return response(400, {
      error: "Invalid URL. Must be a fully-qualified http or https URL.",
      example: "https://example.com/some/path?query=value",
    });
  }

  // ── 3. Generate a unique shortId with collision retry ─────────────────────
  //
  // PutItem with ConditionExpression: attribute_not_exists(shortId) is atomic.
  // If two concurrent Lambdas happen to generate the same ID, exactly one will
  // succeed and the other gets ConditionalCheckFailedException → retries.
  //
  let shortId;
  let saved = false;
  const ttlEpoch  = expiryEpoch();
  const createdAt = new Date().toISOString();

  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    shortId = generateShortId();

    try {
      await docClient.send(
        new PutCommand({
          TableName: TABLE_NAME,
          Item: {
            shortId,
            originalUrl: trimmedUrl,
            createdAt,
            ttl: ttlEpoch,        // DynamoDB TTL field (epoch seconds)
          },
          // Atomic write guard — fail if this shortId already exists
          ConditionExpression: "attribute_not_exists(shortId)",
        })
      );
      saved = true;
      break; // success
    } catch (err) {
      if (err.name === "ConditionalCheckFailedException") {
        // Collision — extremely rare but handled gracefully
        continue;
      }
      // Unexpected DynamoDB error — surface it
      console.error("DynamoDB PutItem error:", err);
      throw err;
    }
  }

  if (!saved) {
    // All 3 attempts collided — practically impossible with 56B IDs
    return response(500, {
      error: "Could not generate a unique short ID after multiple attempts. Please retry.",
    });
  }

  // ── 4. Return the short URL ───────────────────────────────────────────────
  const expiresAt = new Date(ttlEpoch * 1000).toISOString();

  return response(201, {
    shortId,
    shortUrl:    `${BASE_URL}/${shortId}`,
    originalUrl: trimmedUrl,
    expiresAt,
  });
};
