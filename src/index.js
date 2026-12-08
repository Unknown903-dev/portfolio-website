import { DurableObject } from "cloudflare:workers";
import { appendMessage, readMessages } from "./github.js";

const NAME_MAX = 20;
const MESSAGE_MAX = 500;
const COOLDOWN_SECONDS = 60; // one message per sender per minute
const DAILY_LIMIT = 50; // messages from everyone combined...
const DAY_SECONDS = 24 * 60 * 60; // ...in any rolling 24 hours
const DAILY_LIMITER_NAME = "all-senders";
const MAX_BODY_LENGTH = 8 * 1024;
const BOARD_SIZE = 20; // newest messages shown on the message board
const BOARD_CACHE_SECONDS = 5 * 60;

export default {
  async fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);

    if (pathname === "/api/messages") {
      if (request.method === "GET") {
        return listMessages(request, env, ctx);
      }

      if (request.method === "POST") {
        return createMessage(request, env, ctx);
      }

      return json({ error: "Method not allowed." }, 405, { Allow: "GET, POST" });
    }

    if (pathname.startsWith("/api/")) {
      return json({ error: "Not found." }, 404);
    }

    return env.ASSETS.fetch(request);
  },
};

// The board is cached in Cloudflare (per data center) so page views don't
// each read the file from GitHub. A new message refreshes the cache at once;
// an edit made directly on GitHub shows up within BOARD_CACHE_SECONDS.
async function listMessages(request, env, ctx) {
  const cacheKey = boardCacheKey(request);
  const cached = await caches.default.match(cacheKey);

  if (cached) {
    return json(await cached.json());
  }

  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) {
    console.error("GITHUB_TOKEN or GITHUB_REPO is not configured.");
    return json({ error: "Messages are not set up yet." }, 503);
  }

  let messages;

  try {
    messages = await readMessages(env);
  } catch (error) {
    console.error(error);
    return json({ error: "Messages could not be loaded." }, 502);
  }

  const board = { messages: newestFirst(messages) };
  ctx.waitUntil(cacheBoard(cacheKey, board));
  return json(board);
}

async function createMessage(request, env, ctx) {
  // Only accept browser posts from this site. Requiring JSON also forces a CORS
  // preflight for cross-site requests, which this Worker never approves.
  const origin = request.headers.get("Origin");

  if (origin && origin !== new URL(request.url).origin) {
    return json({ error: "Forbidden." }, 403);
  }

  if (!(request.headers.get("Content-Type") || "").includes("application/json")) {
    return json({ error: "Send the message as JSON." }, 415);
  }

  if (Number(request.headers.get("Content-Length")) > MAX_BODY_LENGTH) {
    return json({ error: "Request is too large." }, 413);
  }

  const raw = await request.text();

  if (raw.length > MAX_BODY_LENGTH) {
    return json({ error: "Request is too large." }, 413);
  }

  let body;

  try {
    body = JSON.parse(raw);
  } catch {
    return json({ error: "Request is not valid JSON." }, 400);
  }

  if (!body || typeof body !== "object") {
    return json({ error: "Request is not valid JSON." }, 400);
  }

  // Honeypot: the "website" field is hidden from people, so only bots fill it.
  // Pretend it worked so they don't retry.
  if (body.website) {
    return json({ ok: true, retryAfter: COOLDOWN_SECONDS }, 201);
  }

  const name = cleanName(body.name);
  const message = cleanMessage(body.message);
  const invalid = validate(name, message);

  if (invalid) {
    return json({ error: invalid }, 400);
  }

  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) {
    console.error("GITHUB_TOKEN or GITHUB_REPO is not configured.");
    return json({ error: "Messaging is not set up yet. Please try email instead." }, 503);
  }

  const senderLimiter = getLimiter(env, senderKey(request.headers.get("CF-Connecting-IP") || "unknown"));
  const senderSlot = await senderLimiter.consume(1, COOLDOWN_SECONDS);

  if (!senderSlot.ok) {
    return tooManyRequests(`Please wait ${senderSlot.retryAfter}s before sending another message.`, senderSlot.retryAfter);
  }

  // Checked second, so senders still in their cooldown don't use up the day's slots.
  const dailyLimiter = getLimiter(env, DAILY_LIMITER_NAME);
  const dailySlot = await dailyLimiter.consume(DAILY_LIMIT, DAY_SECONDS);

  if (!dailySlot.ok) {
    await senderLimiter.release(senderSlot.stamp);
    return tooManyRequests(
      "The daily message limit has been reached. Please try again later, or email me instead.",
      dailySlot.retryAfter
    );
  }

  let messages;

  try {
    messages = await appendMessage(env, { name, message, sentAt: new Date() });
  } catch (error) {
    console.error(error);
    // The message never arrived, so it shouldn't count against either limit.
    await Promise.all([senderLimiter.release(senderSlot.stamp), dailyLimiter.release(dailySlot.stamp)]);
    return json({ error: "Your message could not be sent. Please try again." }, 502);
  }

  // Send back the updated board so the sender sees their message right away,
  // and refresh the cached board for everyone else.
  const board = { messages: newestFirst(messages) };
  ctx.waitUntil(cacheBoard(boardCacheKey(request), board));
  return json({ ok: true, retryAfter: COOLDOWN_SECONDS, ...board }, 201);
}

function newestFirst(messages) {
  return messages.slice(-BOARD_SIZE).reverse();
}

function boardCacheKey(request) {
  return new Request(new URL("/api/messages", request.url));
}

async function cacheBoard(cacheKey, board) {
  try {
    const response = new Response(JSON.stringify(board), {
      headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${BOARD_CACHE_SECONDS}` },
    });
    await caches.default.put(cacheKey, response);
  } catch (error) {
    console.error("Could not cache the message board:", error);
  }
}

function getLimiter(env, name) {
  return env.MESSAGE_LIMITER.get(env.MESSAGE_LIMITER.idFromName(name));
}

function tooManyRequests(error, retryAfter) {
  return json({ error, retryAfter }, 429, { "Retry-After": String(retryAfter) });
}

// IPv6 users usually control a whole /64 and could rotate addresses inside it,
// so the cooldown applies to the /64 prefix. IPv4 addresses are used as is.
function senderKey(ip) {
  if (!ip.includes(":")) {
    return ip;
  }

  const [head, tail] = ip.split("::");
  const groups = head.split(":").filter(Boolean);

  if (tail !== undefined) {
    const tailGroups = tail.split(":").filter(Boolean);
    groups.push(...Array(Math.max(8 - groups.length - tailGroups.length, 0)).fill("0"), ...tailGroups);
  }

  return `${groups.slice(0, 4).map((group) => parseInt(group, 16).toString(16)).join(":")}::/64`;
}

function cleanName(value) {
  if (typeof value !== "string") {
    return "";
  }

  // One line only: control characters and runs of whitespace become one space.
  return value.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
}

function cleanMessage(value) {
  if (typeof value !== "string") {
    return "";
  }

  // Keep newlines and tabs, drop other control characters.
  return value
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "")
    .trim();
}

function validate(name, message) {
  if (!name) {
    return "Please enter your name.";
  }

  if (name.length > NAME_MAX) {
    return `Name must be ${NAME_MAX} characters or fewer.`;
  }

  if (!message) {
    return "Please enter a message.";
  }

  if (message.length > MESSAGE_MAX) {
    return `Message must be ${MESSAGE_MAX} characters or fewer.`;
  }

  return null;
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
  });
}

/**
 * Counts recent sends for one name: one instance per sender (1 per minute)
 * and one shared instance for everyone (50 per 24 hours). Durable Objects
 * handle one request at a time around storage calls, so check-then-record is
 * exact: concurrent requests can't slip past either limit.
 */
export class MessageLimiter extends DurableObject {
  // Records a send if fewer than `limit` happened in the last `windowSeconds`.
  // Returns { ok: true, stamp } or { ok: false, retryAfter } (in seconds).
  async consume(limit, windowSeconds) {
    const now = Date.now();
    const windowMs = windowSeconds * 1000;
    const stamps = ((await this.ctx.storage.get("stamps")) || []).filter((stamp) => stamp > now - windowMs);

    if (stamps.length >= limit) {
      return { ok: false, retryAfter: Math.ceil((stamps[0] + windowMs - now) / 1000) };
    }

    stamps.push(now);
    await this.ctx.storage.put("stamps", stamps);
    await this.ctx.storage.setAlarm(now + windowMs);
    return { ok: true, stamp: now };
  }

  // Takes back a send that didn't happen, e.g. because the GitHub write failed.
  async release(stamp) {
    const stamps = (await this.ctx.storage.get("stamps")) || [];
    const index = stamps.indexOf(stamp);

    if (index !== -1) {
      stamps.splice(index, 1);
      await this.ctx.storage.put("stamps", stamps);
    }
  }

  // The alarm is set for when the newest send leaves the window, so by now
  // every send has expired: forget them all.
  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}
