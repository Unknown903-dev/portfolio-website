import { Buffer } from "node:buffer";

const GITHUB_API = "https://api.github.com";
const MAX_ATTEMPTS = 3;

// Each entry in the file looks like this:
//
//   ----------------------------------------
//   From: Sam
//   Sent: 2026-12-08 09:33:47 UTC
//
//   The message, possibly over several lines.
//
const DIVIDER = "-".repeat(40);
const DIVIDER_LINE = new RegExp(`^${DIVIDER}$`, "gm");

/** Reads every message in the file, oldest first. */
export async function readMessages(env) {
  const file = await readFile(env, filePath(env));
  return parseMessages(file.text);
}

/**
 * Appends one message to a text file in a GitHub repo through the Contents API
 * and returns every message in the updated file, oldest first.
 * Each message becomes one commit. If another message is committed between our
 * read and our write, GitHub answers 409 and we read the file again and retry.
 */
export async function appendMessage(env, { name, message, sentAt }) {
  const path = filePath(env);
  const entry = formatEntry({ name, message, sentAt });

  for (let attempt = 1; ; attempt++) {
    const file = await readFile(env, path);
    const separator = file.text === "" || file.text.endsWith("\n") ? "" : "\n";
    const text = file.text + separator + entry;

    const response = await github(env, contentsUrl(env, path), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        // Fixed text: GitHub acts on commit messages ("fixes #1", @mentions),
        // so visitor input stays out of it. The name is in the file instead.
        message: "New message from portfolio site",
        content: Buffer.from(text, "utf8").toString("base64"),
        ...(file.sha ? { sha: file.sha } : {}),
      }),
    });

    if (response.ok) {
      return parseMessages(text);
    }

    if (response.status !== 409 || attempt === MAX_ATTEMPTS) {
      throw new Error(`GitHub write failed (${response.status}): ${await response.text()}`);
    }
  }
}

function formatEntry({ name, message, sentAt }) {
  const date = sentAt.toISOString().replace("T", " ").slice(0, 19);
  // A message line identical to the divider would start a fake entry (say,
  // "From: Alex") on the message board, so shorten any such line by one dash.
  const body = message.replace(DIVIDER_LINE, DIVIDER.slice(1));
  return `${DIVIDER}\nFrom: ${name}\nSent: ${date} UTC\n\n${body}\n\n`;
}

/** Turns the file back into { name, sent, message } entries, oldest first. */
export function parseMessages(text) {
  const entries = [];
  let lines = null;

  for (const line of text.replace(/\r\n?/g, "\n").split("\n")) {
    if (line === DIVIDER) {
      lines = [];
      entries.push(lines);
    } else if (lines) {
      lines.push(line);
    }
  }

  return entries.map(parseEntry).filter(Boolean);
}

// Entries that don't have the expected shape (say, after a hand edit) are skipped.
function parseEntry(lines) {
  const name = lines[0]?.match(/^From: (.+)$/)?.[1];
  const sent = lines[1]?.match(/^Sent: (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC$/);
  const message = lines.slice(3).join("\n").trim();

  if (!name || !sent || lines[2] !== "" || !message) {
    return null;
  }

  return { name, sent: `${sent[1]}T${sent[2]}Z`, message };
}

function filePath(env) {
  return env.GITHUB_FILE || "message.txt";
}

async function readFile(env, path) {
  const url = contentsUrl(env, path);
  const response = await github(env, url);

  if (response.status === 404) {
    return { sha: null, text: "" };
  }

  if (!response.ok) {
    throw new Error(`GitHub read failed (${response.status}): ${await response.text()}`);
  }

  const data = await response.json();

  if (data.encoding === "base64") {
    return { sha: data.sha, text: Buffer.from(data.content, "base64").toString("utf8") };
  }

  // Files over 1 MB come back without content, so fetch the raw text instead.
  const raw = await github(env, url, { headers: { Accept: "application/vnd.github.raw+json" } });

  if (!raw.ok) {
    throw new Error(`GitHub raw read failed (${raw.status}): ${await raw.text()}`);
  }

  return { sha: data.sha, text: await raw.text() };
}

function contentsUrl(env, path) {
  const encodedPath = path.split("/").map(encodeURIComponent).join("/");
  return `${GITHUB_API}/repos/${env.GITHUB_REPO}/contents/${encodedPath}`;
}

function github(env, url, init = {}) {
  return fetch(url, {
    ...init,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      "User-Agent": "portfolio-message-form",
      "X-GitHub-Api-Version": "2022-11-28",
      ...init.headers,
    },
  });
}
