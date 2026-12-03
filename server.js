// Small server: serves the canvas UI and runs AI Agent nodes through Claude.
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Anthropic from "@anthropic-ai/sdk";

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, "public");
const PORT = Number(process.env.PORT) || 3000;

// Reads ANTHROPIC_API_KEY, or a profile from `ant auth login`.
const client = new Anthropic();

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

async function runAgent({ instructions, input, effort }) {
  const response = await client.beta.messages.create({
    model: "claude-opus-5-5",
    max_tokens: 16000,
    output_config: { effort: ["low", "medium", "high"].includes(effort) ? effort : "medium" },
    // If a safety classifier declines, the API retries on a suitable fallback model.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system:
      (instructions?.trim() || "You are a helpful assistant.") +
      "\n\nYou are one step in a data pipeline. Reply with only the output for the next step, no preamble.",
    messages: [{ role: "user", content: String(input ?? "") || "(no input)" }],
  });

  if (response.stop_reason === "refusal") {
    throw new Error("The model declined this request.");
  }
  const text = response.content
    .filter((b) => b.type === "text")
    .map((b) => b.text)
    .join("");
  return { output: text, stopReason: response.stop_reason };
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "POST" && req.url === "/api/agent") {
      const body = await readBody(req);
      const result = await runAgent(body);
      return sendJson(res, 200, result);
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
    let message = err?.message || String(err);
    if (err instanceof Anthropic.AuthenticationError || /authentication method/i.test(message)) {
      message = "No valid Claude credentials. Run `ant auth login` or set ANTHROPIC_API_KEY, then restart the server.";
    } else if (err instanceof Anthropic.RateLimitError) {
      message = "Rate limited by the Claude API, try again shortly.";
    } else if (err instanceof Anthropic.APIError) {
      message = `Claude API error (${err.status}): ${err.message}`;
    }
    console.error(err);
    sendJson(res, 500, { error: message });
  }
});

server.listen(PORT, () => {
  console.log(`Flow Canvas running at http://localhost:${PORT}`);
});
