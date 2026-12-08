import { DurableObject } from "cloudflare:workers";
import { appendMessage } from "./github.js";

const NAME_MAX = 20;
const MESSAGE_MAX = 500;
const COOLDOWN_SECONDS = 60;
const MAX_BODY_LENGTH = 8 * 1024;

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);

    if (pathname === "/api/message") {
      return handleMessage(request, env);
    }

    if (pathname.startsWith("/api/")) {
      return json({ error: "Not found." }, 404);
    }

    return env.ASSETS.fetch(request);
  },
};

async function handleMessage(request, env) {
  if (request.method !== "POST") {
    return json({ error: "Method not allowed." }, 405, { Allow: "POST" });
  }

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

  const sender = senderKey(request.headers.get("CF-Connecting-IP") || "unknown");
  const limiter = env.MESSAGE_LIMITER.get(env.MESSAGE_LIMITER.idFromName(sender));
  const waitSeconds = await limiter.consume(COOLDOWN_SECONDS);

  if (waitSeconds > 0) {
    return json(
      { error: `Please wait ${waitSeconds}s before sending another message.`, retryAfter: waitSeconds },
      429,
      { "Retry-After": String(waitSeconds) }
    );
  }

  try {
    await appendMessage(env, { name, message, sentAt: new Date() });
  } catch (error) {
    console.error(error);
    // The message never arrived, so don't make the sender wait to retry.
    await limiter.release();
    return json({ error: "Your message could not be sent. Please try again." }, 502);
  }

  return json({ ok: true, retryAfter: COOLDOWN_SECONDS }, 201);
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
 * One instance per sender IP. Durable Objects handle one request at a time
 * around storage calls, so the check-then-set below is exact: no two messages
 * from the same IP can slip through inside the cooldown.
 */
export class MessageLimiter extends DurableObject {
  // Returns 0 if the sender may send now (and starts the cooldown),
  // otherwise the number of seconds left to wait.
  async consume(cooldownSeconds) {
    const now = Date.now();
    const lastSent = (await this.ctx.storage.get("lastSent")) || 0;
    const waitMs = lastSent + cooldownSeconds * 1000 - now;

    if (waitMs > 0) {
      return Math.ceil(waitMs / 1000);
    }

    await this.ctx.storage.put("lastSent", now);
    await this.ctx.storage.setAlarm(now + cooldownSeconds * 1000);
    return 0;
  }

  async release() {
    await this.ctx.storage.delete("lastSent");
  }

  // Once the cooldown is over, forget the sender entirely.
  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}
