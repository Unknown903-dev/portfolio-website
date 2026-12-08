import { Buffer } from "node:buffer";

const GITHUB_API = "https://api.github.com";
const MAX_ATTEMPTS = 3;
const DIVIDER = "-".repeat(40);

/**
 * Appends one message to a text file in a GitHub repo through the Contents API.
 * Each message becomes one commit. If another message is committed between our
 * read and our write, GitHub answers 409 and we read the file again and retry.
 */
export async function appendMessage(env, { name, message, sentAt }) {
  const path = env.GITHUB_FILE || "message.txt";
  const entry = formatEntry({ name, message, sentAt });

  for (let attempt = 1; ; attempt++) {
    const file = await readFile(env, path);
    const separator = file.text === "" || file.text.endsWith("\n") ? "" : "\n";

    const response = await github(env, contentsUrl(env, path), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        // Fixed text: GitHub acts on commit messages ("fixes #1", @mentions),
        // so visitor input stays out of it. The name is in the file instead.
        message: "New message from portfolio site",
        content: Buffer.from(file.text + separator + entry, "utf8").toString("base64"),
        ...(file.sha ? { sha: file.sha } : {}),
      }),
    });

    if (response.ok) {
      return;
    }

    if (response.status !== 409 || attempt === MAX_ATTEMPTS) {
      throw new Error(`GitHub write failed (${response.status}): ${await response.text()}`);
    }
  }
}

function formatEntry({ name, message, sentAt }) {
  const date = sentAt.toISOString().replace("T", " ").slice(0, 19);
  return `${DIVIDER}\nFrom: ${name}\nSent: ${date} UTC\n\n${message}\n\n`;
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
