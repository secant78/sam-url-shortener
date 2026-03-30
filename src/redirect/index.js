"use strict";

/**
 * GET /{shortId}
 *
 * Looks up the shortId in DynamoDB.
 *   → Found:     301 redirect to the original URL
 *   → Not found: 404 JSON error
 *
 * Lambda Proxy Integration means API Gateway passes the raw event object and
 * expects the handler to return { statusCode, headers, body } directly —
 * no mapping templates required.
 */

const { DynamoDBClient } = require("@aws-sdk/client-dynamodb");
const { DynamoDBDocumentClient, GetCommand } = require("@aws-sdk/lib-dynamodb");

// ── DynamoDB client (reused across warm invocations) ────────────────────────
const ddbClient = new DynamoDBClient({});
const docClient = DynamoDBDocumentClient.from(ddbClient);

const TABLE_NAME = process.env.TABLE_NAME;

// ─────────────────────────────────────────────────────────────────────────────
// Handler
// ─────────────────────────────────────────────────────────────────────────────
exports.handler = async (event) => {
  // ── 1. Extract shortId from path ──────────────────────────────────────────
  //   API Gateway populates event.pathParameters when a path template like
  //   /{shortId} is used. With Lambda Proxy Integration this is automatic.
  const { shortId } = event.pathParameters || {};

  if (!shortId) {
    return {
      statusCode: 400,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ error: "Missing shortId in path." }),
    };
  }

  // ── 2. Look up the shortId in DynamoDB ────────────────────────────────────
  let item;
  try {
    const result = await docClient.send(
      new GetCommand({
        TableName: TABLE_NAME,
        Key: { shortId },
        // Only fetch the fields we actually need — reduces read cost
        ProjectionExpression: "originalUrl, ttl",
      })
    );
    item = result.Item;
  } catch (err) {
    console.error("DynamoDB GetItem error:", err);
    return {
      statusCode: 500,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ error: "Internal server error. Please try again." }),
    };
  }

  // ── 3. Handle not-found ───────────────────────────────────────────────────
  //
  // DynamoDB TTL deletion is eventually consistent — items can linger for up
  // to 48 hours past their TTL epoch. We check here so expired links return
  // a 404 immediately rather than redirecting to a potentially stale URL.
  //
  if (!item) {
    return {
      statusCode: 404,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        error: `Short URL '${shortId}' not found or has expired.`,
      }),
    };
  }

  const nowEpoch = Math.floor(Date.now() / 1000);
  if (item.ttl && item.ttl < nowEpoch) {
    return {
      statusCode: 404,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        error: `Short URL '${shortId}' has expired.`,
      }),
    };
  }

  // ── 4. Redirect ───────────────────────────────────────────────────────────
  //
  // 301 = Permanent redirect (browser caches it).
  // Cache-Control: no-cache forces a round-trip so future TTL expiry or
  // URL updates are respected. Use 301 without Cache-Control only if you
  // never need to change where a shortId points.
  //
  return {
    statusCode: 301,
    headers: {
      Location:      item.originalUrl,
      "Cache-Control": "no-cache, no-store, must-revalidate",
    },
    body: "",
  };
};
