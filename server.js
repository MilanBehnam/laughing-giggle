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

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "POST" && req.url === "/api/agent") {
      const body = await readBody(req);
      return sendJson(res, 200, await runAgent(body));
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
