// Small server: serves the canvas UI and runs AI Agent nodes through the local `claude` CLI.
// No API key needed: the CLI uses whatever account you're signed in to with `claude` (/login).
import http from "node:http";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(here, "public");
const PORT = Number(process.env.PORT) || 3000;
const CLAUDE_BIN = process.env.CLAUDE_BIN || "claude";
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || ""; // empty = the CLI's default model
const AGENT_TIMEOUT_MS = Number(process.env.AGENT_TIMEOUT_MS) || 5 * 60 * 1000;
const FETCH_TIMEOUT_MS = 20 * 1000;
const FETCH_MAX_BYTES = 25 * 1024 * 1024;
const BODY_MAX_BYTES = 40 * 1024 * 1024; // a 25 MB PDF is ~34 MB once base64-encoded
// Templates and generated PDFs are kept here, on your computer.
const DATA_DIR = path.resolve(process.env.FLOW_DATA_DIR || path.join(here, "data"));
const TEMPLATE_DIR = path.join(DATA_DIR, "templates");
const OUTPUT_DIR = path.join(DATA_DIR, "outputs");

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
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > BODY_MAX_BYTES) throw new Error("That upload is too large (limit is about 25 MB).");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

// A JSON Schema from the canvas describing the exact answer shape (or none for free text).
function checkSchema(schema) {
  if (schema == null) return null;
  const text = JSON.stringify(schema);
  if (typeof schema !== "object" || schema.type !== "object" || text.length > 20000) {
    throw new Error("The agent's output format is invalid.");
  }
  return text;
}

// ---------- MCP: blocks that use other apps through MCP servers ----------
// MCP servers come from your Claude Code setup (`claude mcp add --scope user …`, claude.ai connectors)
// plus an optional mcp.json in this folder, just for this app.
const MCP_CONFIG = path.resolve(process.env.FLOW_MCP_CONFIG || path.join(here, "mcp.json"));
const mcpToolPrefix = (server) => `mcp__${server.replace(/[^a-zA-Z0-9_-]/g, "_")}__`;

async function mcpConfigArgs() {
  try {
    await fs.access(MCP_CONFIG);
    return ["--mcp-config", MCP_CONFIG];
  } catch {
    return [];
  }
}

// Start the claude CLI with stream-json output and collect what happens.
function runClaudeStream(args, stdinText, { stopAfterInit = false, timeoutMs = AGENT_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(CLAUDE_BIN, ["-p", "--output-format", "stream-json", "--verbose", ...args],
      { cwd: here, stdio: ["pipe", "pipe", "pipe"] });
    const out = { init: null, toolUses: [], toolErrors: [], result: null };
    let buffer = "", stderr = "", finished = false;
    const finish = (fn) => { if (!finished) { finished = true; clearTimeout(timer); fn(); } };
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      finish(() => reject(new Error(`The claude CLI took longer than ${Math.round(timeoutMs / 1000)}s and was stopped.`)));
    }, timeoutMs);

    const handle = (line) => {
      let e;
      try { e = JSON.parse(line); } catch { return; }
      if (e.type === "system" && e.subtype === "init") {
        out.init = e;
        if (stopAfterInit) { child.kill("SIGTERM"); finish(() => resolve(out)); }
      } else if (e.type === "assistant") {
        for (const b of e.message?.content || []) if (b.type === "tool_use") out.toolUses.push(b.name);
      } else if (e.type === "user") {
        for (const b of e.message?.content || []) {
          if (b.type === "tool_result" && b.is_error) {
            const text = Array.isArray(b.content) ? b.content.map((c) => c.text || "").join(" ") : String(b.content || "");
            out.toolErrors.push(text.slice(0, 300));
          }
        }
      } else if (e.type === "result") {
        out.result = e;
      }
    };
    child.stdout.on("data", (d) => {
      buffer += d;
      let i;
      while ((i = buffer.indexOf("\n")) >= 0) { handle(buffer.slice(0, i)); buffer = buffer.slice(i + 1); }
    });
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (err) => finish(() => reject(new Error(err.code === "ENOENT"
      ? `Couldn't find the "${CLAUDE_BIN}" command. Install Claude Code, or set CLAUDE_BIN to its path.`
      : err.message))));
    child.on("close", (code) => finish(() => {
      if (buffer.trim()) handle(buffer);
      if (out.result || (stopAfterInit && out.init)) return resolve(out);
      const detail = (stderr || `exit code ${code}`).trim();
      reject(new Error(`claude CLI failed: ${detail.slice(0, 500)}`));
    }));
    child.stdin.end(stdinText || "(no input)");
  });
}

// Which MCP servers and tools are available. Starts the CLI, reads its startup report, and stops it.
let mcpCache = null;
async function listMcp({ refresh } = {}) {
  if (mcpCache && !refresh && Date.now() - mcpCache.at < 5 * 60 * 1000) return mcpCache.data;
  // Slow apps (e.g. remote ones that sign in) can still be "pending" when Claude starts; try again a couple of times.
  let run;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 3000));
    run = await runClaudeStream(
      [...(await mcpConfigArgs()), "--tools", "", "--no-session-persistence", "--max-turns", "1"],
      "Reply with OK.",
      { stopAfterInit: true, timeoutMs: 90 * 1000 },
    );
    if (!(run.init?.mcp_servers || []).some((s) => s.status === "pending")) break;
  }
  const tools = run.init?.tools || [];
  const servers = (run.init?.mcp_servers || []).map((srv) => {
    const prefix = mcpToolPrefix(srv.name);
    return {
      name: srv.name,
      status: srv.status, // connected, failed, needs-auth, pending, …
      tools: tools.filter((t) => t.startsWith(prefix)).map((t) => t.slice(prefix.length)).sort(),
    };
  });
  const data = { servers, configFile: MCP_CONFIG };
  if (!servers.some((s) => s.status === "pending")) mcpCache = { at: Date.now(), data };
  return data;
}

async function runMcp({ server, tools, instructions, input, effort, memory, schema }) {
  if (!server) throw new Error("Choose an app (MCP server) first.");
  const allowed = (Array.isArray(tools) ? tools : []).map((t) => mcpToolPrefix(server) + String(t));
  if (!allowed.length) throw new Error("Tick at least one tool this block may use.");
  const schemaText = checkSchema(schema);
  const notes = (Array.isArray(memory) ? memory : []).map((m) => String(m).trim()).filter(Boolean);
  const system =
    (notes.length ? "Background instructions (memory). Always follow these:\n" + notes.map((m) => `- ${m}`).join("\n") + "\n\n" : "") +
    `You work with the app "${server}" through its tools. You may only use these tools: ${tools.join(", ")}. ` +
    "If the task needs a tool you can't use, say so plainly and don't try to work around it.\n\n" +
    "Your task:\n" + (instructions?.trim() || "Do what the input asks.") +
    "\n\nYou are one step in a data pipeline. When the task is to read or fetch something, reply with that content in full. " +
    "When you change something, reply with a short summary of exactly what changed. No preamble.";

  const args = [
    ...(await mcpConfigArgs()),
    "--system-prompt", system,
    "--tools", "", // no file or shell access, only the allowed MCP tools
    "--allowedTools", ...allowed,
    "--no-session-persistence",
    "--effort", ["low", "medium", "high"].includes(effort) ? effort : "medium",
  ];
  if (CLAUDE_MODEL) args.push("--model", CLAUDE_MODEL);
  if (schemaText) args.push("--json-schema", schemaText);

  const run = await runClaudeStream(args, String(input ?? ""));
  const srv = (run.init?.mcp_servers || []).find((x) => x.name === server);
  if (!srv) throw new Error(`The app "${server}" isn't set up in Claude Code any more. Click ↻ to refresh the list.`);
  if (srv.status !== "connected") {
    throw new Error(`"${server}" isn't connected (status: ${srv.status}). ` +
      (srv.status === "needs-auth" ? `Run \`claude mcp login "${server}"\` in a terminal, or sign in with /mcp in claude.` : "Check it with `claude mcp list`."));
  }
  const r = run.result;
  const prefix = mcpToolPrefix(server);
  const used = [...new Set(run.toolUses)].filter((t) => t.startsWith(prefix)).map((t) => t.slice(prefix.length));
  const blocked = [...new Set((r?.permission_denials || []).map((d) => d.tool_name))].map((t) => t.startsWith(prefix) ? t.slice(prefix.length) : t);
  if (!r || r.is_error) throw new Error(`The MCP step failed: ${String(r?.result || "no answer").slice(0, 400)}`);

  let output = r.result;
  if (schemaText) {
    output = r.structured_output;
    if (output === undefined) { try { output = JSON.parse(r.result); } catch {} }
    if (!output || typeof output !== "object") throw new Error("The answer didn't come back in the requested format.");
  }
  return { output, used, blocked };
}

function runAgent({ instructions, input, effort, memory, schema }) {
  const schemaText = checkSchema(schema);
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
  if (schemaText) args.push("--json-schema", schemaText); // the answer must match this shape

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
      if (parsed && !parsed.is_error && schemaText) {
        let data = parsed.structured_output;
        if (data === undefined) { try { data = JSON.parse(parsed.result); } catch {} }
        if (data && typeof data === "object") return resolve({ output: data });
        return reject(new Error("The agent didn't answer in the requested format. Try again, or simplify the fields."));
      }
      if (parsed && !parsed.is_error && typeof parsed.result === "string") {
        return resolve({ output: parsed.result });
      }
      if (/unknown option.*json-schema/i.test(stderr)) {
        return reject(new Error("Your claude CLI is too old for set output formats. Run `claude update`, then try again."));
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
  const raw = Buffer.concat(chunks);
  let text = raw.toString("utf8");
  if (!res.ok) throw new Error(`${target.host} answered ${res.status} ${res.statusText}: ${text.slice(0, 200)}`);

  const type = res.headers.get("content-type") || "";
  if ((/pdf/i.test(type) || raw.subarray(0, 5).toString() === "%PDF-") && format !== "raw") {
    if (truncated) throw new Error("That PDF is larger than 25 MB.");
    const pdf = await pdfToText(raw);
    if (pdf.empty) throw new Error("That PDF has no selectable text (it may be scanned images).");
    return { output: pdf.text, contentType: type };
  }
  if (/json/i.test(type) && !truncated) {
    try { return { output: JSON.parse(text), contentType: type }; } catch {}
  }
  if (format !== "raw" && /html/i.test(type)) text = htmlToText(text);
  if (truncated) text += "\n\n[cut off: the response was larger than 25 MB]";
  return { output: text, contentType: type };
}

// Pull the text out of a PDF, page by page.
// The PDF reader is loaded on first use, so the app still starts if `npm install` hasn't been run.
let pdfjs;
async function loadPdfjs() {
  if (!pdfjs) {
    try {
      pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    } catch {
      throw new Error("The PDF reader isn't installed. Stop the app, run `npm install` in its folder, then `npm start` again.");
    }
  }
  return pdfjs;
}

async function pdfToText(bytes) {
  const { getDocument } = await loadPdfjs();
  let doc;
  try {
    doc = await getDocument({ data: new Uint8Array(bytes), isEvalSupported: false, useSystemFonts: true }).promise;
  } catch (err) {
    throw new Error(/password/i.test(err?.message) ? "This PDF is password-protected." : "This file couldn't be read as a PDF.");
  }
  const pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const content = await (await doc.getPage(i)).getTextContent();
    pages.push(content.items.map((it) => (it.str ?? "") + (it.hasEOL ? "\n" : "")).join("").trim());
  }
  await doc.destroy();
  const text = pages.map((t, i) => (doc.numPages > 1 ? `--- Page ${i + 1} ---\n${t}` : t)).join("\n\n").trim();
  return { text, pages: pages.length, empty: !pages.some((t) => t) };
}

function guessType(body) {
  try { JSON.parse(body); return "application/json"; } catch { return "text/plain; charset=utf-8"; }
}

// ---------- PDF output ----------
let pdfOut;
async function loadPdfOut() {
  if (!pdfOut) {
    try {
      pdfOut = await import("./pdf-output.js");
    } catch {
      throw new Error("The PDF writer isn't installed. Stop the app, run `npm install` in its folder, then `npm start` again.");
    }
  }
  return pdfOut;
}

const TEMPLATE_ID = /^[a-f0-9]{16}$/;

async function saveTemplate({ name, data }) {
  const bytes = Buffer.from(String(data || ""), "base64");
  if (bytes.subarray(0, 5).toString() !== "%PDF-") throw new Error("That file isn't a PDF.");
  const { describeTemplate } = await loadPdfOut();
  const info = await describeTemplate(bytes);
  const id = crypto.randomBytes(8).toString("hex");
  await fs.mkdir(TEMPLATE_DIR, { recursive: true });
  await fs.writeFile(path.join(TEMPLATE_DIR, `${id}.pdf`), bytes);
  return { id, name: String(name || "template.pdf"), ...info };
}

function safeFileName(name) {
  const base = String(name || "output").replace(/\.pdf$/i, "").replace(/[^\p{L}\p{N} ._-]+/gu, "-").trim().slice(0, 80);
  return (base || "output") + ".pdf";
}

async function makePdf({ templateId, content, fileName, options }) {
  const { renderPdf } = await loadPdfOut();
  let templateBytes = null;
  if (templateId) {
    if (!TEMPLATE_ID.test(templateId)) throw new Error("Unknown template.");
    try {
      templateBytes = await fs.readFile(path.join(TEMPLATE_DIR, `${templateId}.pdf`));
    } catch {
      throw new Error("The template file is missing on this computer. Choose the template PDF again.");
    }
  }
  const result = await renderPdf({ templateBytes, content, options });
  const name = safeFileName(fileName);
  const stored = `${Date.now()}-${name}`;
  await fs.mkdir(OUTPUT_DIR, { recursive: true });
  await fs.writeFile(path.join(OUTPUT_DIR, stored), result.bytes);
  return {
    url: `/files/outputs/${encodeURIComponent(stored)}`,
    fileName: name,
    savedTo: path.join(OUTPUT_DIR, stored),
    pages: result.pages,
    mode: result.mode,
    filled: result.filled,
    warnings: result.warnings,
  };
}

async function serveDataFile(req, res, urlPath, asDownload) {
  const m = urlPath.match(/^\/files\/(outputs|templates)\/([^/]+)$/);
  if (!m) return sendJson(res, 404, { error: "Not found" });
  const dir = m[1] === "outputs" ? OUTPUT_DIR : TEMPLATE_DIR;
  const file = path.join(dir, m[2]);
  if (path.dirname(file) !== dir || !file.endsWith(".pdf")) return sendJson(res, 403, { error: "Forbidden" });
  try {
    const data = await fs.readFile(file);
    const shown = m[1] === "outputs" ? m[2].replace(/^\d+-/, "") : "template.pdf";
    res.writeHead(200, {
      "Content-Type": "application/pdf",
      "Content-Disposition": `${asDownload ? "attachment" : "inline"}; filename*=UTF-8''${encodeURIComponent(shown)}`,
    });
    res.end(data);
  } catch {
    sendJson(res, 404, { error: "That file no longer exists." });
  }
}

// Only accept API calls from this app's own page. Requiring a JSON content type forces a
// browser preflight for cross-site requests (which this server never approves), and the Host
// check stops DNS-rebinding tricks. Together, other websites can't use your claude CLI or
// make requests through this server.
function isLocalHost(req) {
  const host = (req.headers.host || "").toLowerCase();
  return host === `localhost:${PORT}` || host === `127.0.0.1:${PORT}`;
}
function isTrustedApiRequest(req) {
  const okHost = isLocalHost(req);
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
    if (req.method === "POST" && req.url === "/api/pdf") {
      const { data } = await readBody(req);
      const bytes = Buffer.from(String(data || ""), "base64");
      if (bytes.subarray(0, 5).toString() !== "%PDF-") throw new Error("That file isn't a PDF.");
      const pdf = await pdfToText(bytes);
      if (pdf.empty) throw new Error("This PDF has no selectable text (it may be scanned images), so there's nothing to read.");
      return sendJson(res, 200, { text: pdf.text, pages: pdf.pages });
    }
    if (req.method === "POST" && req.url === "/api/mcp/list") {
      return sendJson(res, 200, await listMcp(await readBody(req)));
    }
    if (req.method === "POST" && req.url === "/api/mcp/run") {
      return sendJson(res, 200, await runMcp(await readBody(req)));
    }
    if (req.method === "POST" && req.url === "/api/template") {
      return sendJson(res, 200, await saveTemplate(await readBody(req)));
    }
    if (req.method === "POST" && req.url === "/api/render-pdf") {
      return sendJson(res, 200, await makePdf(await readBody(req)));
    }
    if (req.method === "POST" && req.url === "/api/fetch") {
      const body = await readBody(req);
      return sendJson(res, 200, await fetchUrl(body));
    }

    if (req.method === "GET") {
      const reqUrl = new URL(req.url, "http://x");
      const urlPath = decodeURIComponent(reqUrl.pathname);
      if (urlPath.startsWith("/files/")) {
        if (!isLocalHost(req)) return sendJson(res, 403, { error: "Forbidden" });
        return serveDataFile(req, res, urlPath, reqUrl.searchParams.has("download"));
      }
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
  loadPdfjs().catch(() => console.warn("Note: PDF support is off until you run `npm install`."));
});
