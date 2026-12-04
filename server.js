// Small server: serves the canvas UI and runs AI Agent nodes through the local `claude` CLI.
// No API key needed: the CLI uses whatever account you're signed in to with `claude` (/login).
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, "public");
const PORT = Number(process.env.PORT) || 3000;
const CLAUDE_BIN = process.env.CLAUDE_BIN || "claude";
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || ""; // empty = the CLI's default model
const AGENT_TIMEOUT_MS = Number(process.env.AGENT_TIMEOUT_MS) || 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 20 * 1000;
const FETCH_MAX_BYTES = 2 * 1024 * 1024;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
};

function sendJson(res, status, body) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

function runAgent({ instructions, input, effort, memory }) {
  const notes = (Array.isArray(memory) ? memory : [])
    .map((m) => String(m).trim())
    .filter(Boolean);
  const system =
    (notes.length
      ? "Background instructions (memory). Always follow these:\n" + notes.map((m) => `- ${m}`).join("\n") + "\n\n"
      : "") +
    "Your task:\n" +
    (instructions?.trim() || "You are a helpful assistant.") +
    "\n\nYou are one step in a data pipeline. Reply with only the output for the next step, no preamble.";

  const args = [
    "-p",
    "--output-format", "json",
    "--system-prompt", system,
    "--tools", "",               // plain text in, text out: no file or shell access
    "--strict-mcp-config",       // don't load your MCP servers for these calls
    "--no-session-persistence",  // don't fill your session history with pipeline runs
    "--effort", ["low", "medium", "high"].includes(effort) ? effort : "medium",
  ];
  if (CLAUDE_MODEL) args.push("--model", CLAUDE_MODEL);

  return new Promise((resolve, reject) => {
    // Arguments are passed directly (no shell), and the input goes in on stdin.
    const child = spawn(CLAUDE_BIN, args, { cwd: os.tmpdir(), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`The claude CLI took longer than ${AGENT_TIMEOUT_MS / 1000}s and was stopped.`));
    }, AGENT_TIMEOUT_MS);

    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(new Error(err.code === "ENOENT"
        ? `Couldn't find the "${CLAUDE_BIN}" command. Install Claude Code, or set CLAUDE_BIN to its path.`
        : err.message));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      let parsed = null;
      try { parsed = JSON.parse(stdout); } catch {}
      if (parsed && !parsed.is_error && typeof parsed.result === "string") {
        return resolve({ output: parsed.result });
      }
      const detail = (parsed?.result || stderr || stdout || `exit code ${code}`).toString().trim();
      const hint = /log ?in|auth|credential|api key/i.test(detail)
        ? " Run `claude` in a terminal and sign in with /login, then try again."
        : "";
      reject(new Error(`claude CLI failed: ${detail.slice(0, 500)}${hint}`));
    });

    child.stdin.end(String(input ?? "") || "(no input)");
  });
}

// Turn an HTML page into readable plain text.
function htmlToText(html) {
  const entities = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return html
    .replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article)[^>]*>/gi, "\n")
    .replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, " ") // tags, even with ">" inside quoted attributes
    .replace(/&(#x?[0-9a-f]+|\w+);/gi, (m, e) => {
      if (e[0] === "#") {
        const code = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(code) ? String.fromCodePoint(code) : m;
      }
      return entities[e.toLowerCase()] ?? m;
    })
    .replace(/[ \t\f\v\r]+/g, " ")
    .replace(/ *\n[ \n]*/g, "\n")
    .trim();
}

async function fetchUrl({ url, method, body, format }) {
  let target;
  try { target = new URL(String(url)); } catch { throw new Error(`Not a valid URL: ${url}`); }
  if (!["http:", "https:"].includes(target.protocol)) throw new Error("Only http:// and https:// URLs are supported.");
  const verb = method === "POST" ? "POST" : "GET";

  let res;
  try {
    res = await fetch(target, {
      method: verb,
      redirect: "follow",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      headers: { "User-Agent": "FlowCanvas/0.1", ...(verb === "POST" ? { "Content-Type": guessType(body) } : {}) },
      body: verb === "POST" ? String(body ?? "") : undefined,
    });
  } catch (err) {
    const why = err?.name === "TimeoutError" ? `no response within ${FETCH_TIMEOUT_MS / 1000}s` : (err?.cause?.message || err.message);
    throw new Error(`Couldn't reach ${target.host}: ${why}`);
  }

  // Read at most FETCH_MAX_BYTES so a huge download can't swamp the flow.
  const reader = res.body?.getReader();
  const chunks = [];
  let size = 0, truncated = false;
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > FETCH_MAX_BYTES) { truncated = true; await reader.cancel(); break; }
    chunks.push(value);
  }
  let text = Buffer.concat(chunks).toString("utf8");
  if (!res.ok) throw new Error(`${target.host} answered ${res.status} ${res.statusText}: ${text.slice(0, 200)}`);

  const type = res.headers.get("content-type") || "";
  if (/json/i.test(type) && !truncated) {
    try { return { output: JSON.parse(text), contentType: type }; } catch {}
  }
  if (format !== "raw" && /html/i.test(type)) text = htmlToText(text);
  if (truncated) text += "\n\n[cut off: the response was larger than 2 MB]";
  return { output: text, contentType: type };
}

function guessType(body) {
  try { JSON.parse(body); return "application/json"; } catch { return "text/plain; charset=utf-8"; }
}

// Only accept API calls from this app's own page. Requiring a JSON content type forces a
// browser preflight for cross-site requests (which this server never approves), and the Host
// check stops DNS-rebinding tricks. Together, other websites can't use your claude CLI or
// make requests through this server.
function isTrustedApiRequest(req) {
  const host = (req.headers.host || "").toLowerCase();
  const okHost = host === `localhost:${PORT}` || host === `127.0.0.1:${PORT}`;
  const okType = (req.headers["content-type"] || "").toLowerCase().startsWith("application/json");
  return okHost && okType;
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "POST" && req.url.startsWith("/api/") && !isTrustedApiRequest(req)) {
      return sendJson(res, 403, { error: "Forbidden" });
    }
    if (req.method === "POST" && req.url === "/api/agent") {
      const body = await readBody(req);
      return sendJson(res, 200, await runAgent(body));
    }
    if (req.method === "POST" && req.url === "/api/fetch") {
      const body = await readBody(req);
      return sendJson(res, 200, await fetchUrl(body));
    }

    if (req.method === "GET") {
      const urlPath = decodeURIComponent(new URL(req.url, "http://x").pathname);
      const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
      const file = path.join(publicDir, rel);
      if (!file.startsWith(publicDir)) return sendJson(res, 403, { error: "Forbidden" });
      try {
        const data = await fs.readFile(file);
        res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
        return res.end(data);
      } catch {
        return sendJson(res, 404, { error: "Not found" });
      }
    }

    sendJson(res, 405, { error: "Method not allowed" });
  } catch (err) {
    console.error(err);
    sendJson(res, 500, { error: err?.message || String(err) });
  }
});

// Bind to localhost only: this server runs the claude CLI on your account.
server.listen(PORT, "127.0.0.1", () => {
  console.log(`Flow Canvas running at http://localhost:${PORT}`);
});
