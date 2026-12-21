// Flow Canvas: nodes on a pan/zoom surface, connected by wires, run in dependency order.
(() => {
  "use strict";

  const STORAGE_KEY = "flow-canvas:v1";
  const viewport = document.getElementById("viewport");
  const world = document.getElementById("world");
  const wiresSvg = document.getElementById("wires");
  const nodesEl = document.getElementById("nodes");
  const menu = document.getElementById("menu");
  const statusEl = document.getElementById("status");
  const SVG_NS = "http://www.w3.org/2000/svg";

  // ---------- Node type definitions ----------
  // "Answer format" settings shared by AI Agent and MCP blocks.
  const ANSWER_FORMAT_FIELDS = [
    { key: "outputType", label: "Answer format", kind: "select", rerender: true,
      options: [["text", "Free text"], ["fields", "Fields (structured data)"], ["choice", "One choice from a list"]] },
    { key: "outputFields", label: "Fields, one per line:  name: type - description", kind: "code", rows: 5,
      placeholder: "title: text - the job title\nyears: number - years of experience required\nremote: yes/no\nlevel: Junior | Medior | Senior\nskills: [] - required skills",
      when: (n) => n.data.outputType === "fields" },
    { kind: "templateFieldsButton", when: (n) => n.data.outputType === "fields" },
    { key: "outputChoices", label: "Choices, one per line", kind: "textarea", rows: 3,
      placeholder: "positive\nnegative\nmixed", when: (n) => n.data.outputType === "choice" },
  ];
  const FORMAT_HELP = {
    fields: "The answer always has exactly these fields. Types: text, number, yes/no, options like A | B | C, or a list: [] (text), number[], [A | B | C]. " +
      "Next blocks get the data: in a Function use input.level, a PDF form fills fields with the same names.",
    choice: "The answer is always exactly one of these choices.",
  };

  const TYPES = {
    input: {
      label: "Input",
      hasIn: (node) => sourceOf(node) === "url", // a URL can be built from an incoming value
      hasOut: true,
      defaults: () => ({ title: "Input", source: "text", text: "", url: "", method: "GET", format: "readable text" }),
      fields: [
        { key: "source", label: "Source", kind: "select", rerender: true,
          options: [["text", "Text"], ["url", "Web URL"], ["pdf", "PDF document"]] },
        { key: "text", label: "Value", kind: "textarea", rows: 4, when: (n) => sourceOf(n) === "text" },
        { key: "url", label: "URL", kind: "text", placeholder: "https://…", when: (n) => sourceOf(n) === "url" },
        { key: "method", label: "Method", kind: "select", options: ["GET", "POST"], when: (n) => sourceOf(n) === "url" },
        { key: "format", label: "Result", kind: "select", options: ["readable text", "raw"], when: (n) => sourceOf(n) === "url" },
        { key: "pdf", label: "PDF document", kind: "pdf", when: (n) => sourceOf(n) === "pdf" },
      ],
      help: (node) => ({
        text: "",
        url: "Fetches the URL when the flow runs. Put {{input}} in the URL to insert an incoming value, or leave it empty to use the incoming value as the URL. With POST, the incoming value is sent as the body. JSON comes back as data; PDF links come back as their text.",
        pdf: "The PDF's text is read once when you choose it and passes on as text. Scanned PDFs (images only) have no text to read.",
      })[sourceOf(node)],
      run: async (node, inputs) => {
        const source = sourceOf(node);
        if (source === "pdf") {
          if (!node.data.pdfText) throw new Error("Choose a PDF file first.");
          return node.data.pdfText;
        }
        if (source !== "url") return node.data.text;
        const incoming = inputs.length ? toText(inputs[0]) : "";
        let url = (node.data.url || "").trim();
        if (!url && incoming) url = incoming.trim();
        url = url.replace(/\{\{\s*input\s*\}\}/g, encodeURIComponent(incoming));
        if (!url) throw new Error("Enter a URL.");
        return api("/api/fetch", {
          url,
          method: node.data.method,
          body: node.data.method === "POST" ? incoming : undefined,
          format: node.data.format === "raw" ? "raw" : "text",
        }).then((b) => b.output);
      },
    },
    function: {
      label: "Function",
      hasIn: true,
      hasOut: true,
      defaults: () => ({ title: "Function", code: "return input;" }),
      fields: [{ key: "code", label: "JavaScript (function body)", kind: "code", rows: 5 }],
      help: "Use `input` (first incoming value), `inputs` (all, in wire order) or `byName[\"Block name\"]`. Can use await.",
      run: async (node, inputs, memory, byName) => {
        const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
        const fn = new AsyncFunction("input", "inputs", "byName", node.data.code);
        return fn(inputs[0], inputs, byName);
      },
    },
    agent: {
      label: "AI Agent",
      hasIn: true,
      hasOut: true,
      defaults: () => ({
        title: "AI Agent",
        instructions: "Summarize the input in one sentence.",
        effort: "medium",
        outputType: "text",
        outputFields: "",
        outputChoices: "",
      }),
      fields: [
        { key: "instructions", label: "Instructions", kind: "textarea", rows: 4 },
        { key: "effort", label: "Effort", kind: "select", options: ["low", "medium", "high"] },
        ...ANSWER_FORMAT_FIELDS,
      ],
      help: (node) => FORMAT_HELP[node.data.outputType] ||
        "Incoming values are joined and sent to Claude with these instructions. Wired Memory blocks are added as background rules.",
      run: async (node, inputs, memory = [], byName = {}) => {
        const input = joinInputs(inputs, byName);
        const schema = agentSchema(node);
        const body = await api("/api/agent", { instructions: node.data.instructions, effort: node.data.effort, input, memory, schema });
        return node.data.outputType === "choice" ? body.output.choice : body.output;
      },
    },
    mcp: {
      label: "MCP",
      hasIn: true,
      hasOut: true,
      defaults: () => ({
        title: "MCP app",
        server: "",
        tools: [],
        instructions: "",
        effort: "medium",
        outputType: "text",
        outputFields: "",
        outputChoices: "",
      }),
      fields: [
        { kind: "mcpServer" },
        { kind: "mcpTools", when: (n) => !!n.data.server },
        { key: "instructions", label: "What to do", kind: "textarea", rows: 4,
          placeholder: "e.g. Read the Google Doc https://docs.google.com/document/d/… and return its full text.\n" +
            "or: In the Google Doc …, replace the Summary section with the incoming text." },
        { key: "effort", label: "Effort", kind: "select", options: ["low", "medium", "high"] },
        ...ANSWER_FORMAT_FIELDS,
      ],
      help: (node) => FORMAT_HELP[node.data.outputType] ||
        "Claude does this using the app's tools, and can only use the tools ticked above. Incoming values are passed along. " +
        "Reading returns the content; changing something returns a summary of what changed.",
      run: async (node, inputs, memory = [], byName = {}) => {
        const input = joinInputs(inputs, byName);
        const schema = agentSchema(node);
        if (!node.data.server) throw new Error("Choose an app (MCP server) in this block first. Set one up as described in the README under \"Connecting apps\".");
        const body = await api("/api/mcp/run", {
          server: node.data.server, tools: node.data.tools, instructions: node.data.instructions,
          effort: node.data.effort, input, memory, schema,
        });
        mcpRunInfo.set(node.id, { used: body.used, blocked: body.blocked });
        return node.data.outputType === "choice" ? body.output.choice : body.output;
      },
    },
    feedback: {
      label: "Feedback",
      hasIn: true,
      hasOut: true,
      defaults: () => ({ title: "Feedback", picks: {}, dropped: {}, lessons: [], history: [], teach: "connected" }),
      fields: [
        { kind: "feedback" },
        { key: "teach", label: "Use what it learned in", kind: "select",
          options: [["connected", "AI blocks connected to this one"], ["all", "Every AI block in the flow"], ["off", "Nowhere (paused)"]] },
      ],
      help: "The flow pauses here. Keep or drop each item, tap 💬 to say why, and press Continue: only kept items go on. " +
        "Claude turns your feedback into lessons, and the connected AI blocks follow them in every later run.",
      run: (node, inputs) => waitForFeedback(node, inputs),
    },
    memory: {
      label: "Memory",
      hasIn: false,
      hasOut: true,
      defaults: () => ({ title: "Memory", text: "Always answer in a friendly, concise tone.", global: false }),
      fields: [
        { key: "text", label: "Basic instructions for AI agents", kind: "textarea", rows: 4 },
        { key: "global", label: "Apply to every AI agent (no wire needed)", kind: "checkbox" },
      ],
      help: "Wire this into AI Agent blocks. They follow it as background rules, not as input to process.",
      run: async (node) => node.data.text,
    },
    output: {
      label: "Output",
      hasIn: true,
      hasOut: false,
      defaults: () => ({
        title: "Output", saveAs: "show", fileName: "",
        margins: "25 20 25 20", firstTop: "", fontSize: "11", font: "sans", flatten: true,
      }),
      fields: [
        { key: "saveAs", label: "Result", kind: "select", rerender: true,
          options: [["show", "Show on canvas"], ["pdf", "Save as PDF"]] },
        { key: "template", label: "Template PDF", kind: "template", when: (n) => isPdfOut(n) },
        { key: "fileName", label: "File name", kind: "text", placeholder: "Uses the block name", when: (n) => isPdfOut(n) },
        { key: "margins", label: "Text area margins, mm (top right bottom left)", kind: "text",
          placeholder: "25 20 25 20", when: (n) => isPdfOut(n) && !templateFields(n).length },
        { key: "firstTop", label: "Page 1 top margin, mm (empty = same)", kind: "text",
          placeholder: "e.g. 45 to clear a letterhead", when: (n) => isPdfOut(n) && !templateFields(n).length },
        { key: "fontSize", label: "Font size", kind: "select", options: ["9", "10", "11", "12", "13", "14", "16"], when: (n) => isPdfOut(n) },
        { key: "font", label: "Font", kind: "select", options: [["sans", "Sans"], ["serif", "Serif"]], when: (n) => isPdfOut(n) },
        { key: "flatten", label: "Lock filled fields (can't be edited afterwards)", kind: "checkbox", default: true,
          when: (n) => isPdfOut(n) && templateFields(n).length > 0 },
      ],
      help: (node) => {
        if (!isPdfOut(node)) return "";
        if (templateFields(node).length) {
          return "Fills the template's fields by name and keeps its design exactly. Easiest: wire in an AI Agent, set its " +
            "Answer format to Fields and click \"Use the fields of the connected PDF template\". Blocks named after a field also fill it.";
        }
        if (node.data.template) {
          return "Your template pages are kept as the background and the text goes inside the margins: template page 1 first, " +
            "its last page for any extra pages. # headings and - bullets are formatted.";
        }
        return "Makes a plain A4 PDF. Add a template PDF to keep your own design (letterhead, CV layout, or a form with fillable fields).";
      },
      run: async (node, inputs, memory, byName) => {
        const value = inputs.length <= 1 ? inputs[0] : inputs;
        if (!isPdfOut(node)) return value;
        const fields = templateFields(node);
        let content;
        if (fields.length) {
          // Form template: merge JSON objects from the inputs, plus blocks named after fields.
          const names = new Set(fields.map((f) => f.name));
          content = {};
          inputs.forEach((v) => { const obj = parseObject(v); if (obj) Object.assign(content, obj); });
          for (const [name, v] of Object.entries(byName || {})) if (names.has(name)) content[name] = toText(v);
          if (!Object.keys(content).length) content = inputs.map(toText).join("\n\n"); // server explains what's needed
        } else {
          content = inputs.map(toText).join("\n\n");
        }
        const d = node.data;
        const result = await api("/api/render-pdf", {
          templateId: d.template?.id,
          content,
          fileName: d.fileName?.trim() || d.title || "output",
          options: { margins: d.margins, firstTop: d.firstTop, fontSize: d.fontSize, font: d.font, flatten: d.flatten !== false },
        });
        return { __pdf: true, ...result };
      },
    },
  };

  // ---------- State ----------
  let state = { nodes: [], edges: [] };
  const view = { x: 40, y: 40, k: 1 };
  let selected = null; // { kind: "node" | "edge", id }
  const results = new Map(); // nodeId -> { value?, error? }
  const pendingFeedback = new Map(); // nodeId -> { groups, info, comments, resolve, reject } while waiting for the user
  const learning = new Set(); // Feedback blocks busy turning feedback into lessons
  const mcpRunInfo = new Map(); // nodeId -> { used, blocked } from the last MCP run
  let running = false;

  const uid = () => Math.random().toString(36).slice(2, 10);
  const findNode = (id) => state.nodes.find((n) => n.id === id);

  const sourceOf = (node) => node.data.source || "text";
  const isPdfOut = (node) => node.type === "output" && node.data.saveAs === "pdf";
  const templateFields = (node) => node.data.template?.fields || [];

  // ---------- Agent answer formats ----------
  // "name: type - description" lines -> list of fields. Types: text, number, yes/no, list, A | B | C.
  function parseFieldSpec(text) {
    const fields = [];
    for (const raw of String(text || "").split("\n")) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const colon = line.indexOf(":");
      const name = (colon < 0 ? line : line.slice(0, colon)).trim();
      if (!name) continue;
      let rest = colon < 0 ? "" : line.slice(colon + 1).trim();
      let description = "";
      const dash = rest.search(/\s[-–—]\s/);
      if (dash >= 0) { description = rest.slice(dash + 3).trim(); rest = rest.slice(0, dash).trim(); }
      const schema = typeSchema(rest);
      if (!schema) {
        throw new Error(`Unknown type "${rest}" for field "${name}". Use text, number, yes/no, ` +
          "options like A | B | C, or a list: [] or list (of text), number[], list of yes/no, [A | B | C].");
      }
      if (description) schema.description = description;
      fields.push({ name, schema });
    }
    return fields;
  }

  // One type written by a person -> JSON Schema. Lists can be written many ways:
  // [], list, array, tags, text[], number[], [number], list of numbers, [A | B | C], list of A | B | C.
  function typeSchema(raw) {
    const t = raw.trim();
    const lower = t.toLowerCase();
    const list = (inner) => {
      const items = inner && inner.trim() ? typeSchema(inner) : { type: "string" };
      return items ? { type: "array", items } : null;
    };
    let m;
    if ((m = t.match(/^\[(.*)\]$/))) return list(m[1]);
    if ((m = t.match(/^(.+?)\s*\[\]$/))) return list(m[1]);
    if ((m = t.match(/^(?:list|array)(?:\s+of\s+(.+))?$/i))) return list(m[1]);
    if (/^(tags|items|bullets|lines)$/.test(lower)) return list("");
    if (t.includes("|")) {
      const options = t.split("|").map((o) => o.trim()).filter(Boolean);
      return options.length ? { type: "string", enum: [...new Set(options)] } : null;
    }
    if (/^(numbers?|nums?|integers?|ints?|amounts?|scores?|decimals?)$/.test(lower)) return { type: "number" };
    if (/^(yes\/no|yes-no|booleans?|bools?|true\/false|checkbox(es)?)$/.test(lower)) return { type: "boolean" };
    if (!t || /^(texts?|strings?|str|words?|sentences?|paragraphs?)$/.test(lower)) return { type: "string" };
    return null;
  }

  function agentSchema(node) {
    const type = node.data.outputType;
    if (type === "fields") {
      const fields = parseFieldSpec(node.data.outputFields);
      if (!fields.length) throw new Error("Add at least one field, e.g. \"summary: text\".");
      const names = new Set();
      for (const f of fields) {
        if (names.has(f.name)) throw new Error(`The field "${f.name}" is listed twice.`);
        names.add(f.name);
      }
      return {
        type: "object",
        properties: Object.fromEntries(fields.map((f) => [f.name, f.schema])),
        required: fields.map((f) => f.name),
        additionalProperties: false,
      };
    }
    if (type === "choice") {
      const choices = [...new Set(String(node.data.outputChoices || "").split("\n").map((c) => c.trim()).filter(Boolean))];
      if (choices.length < 2) throw new Error("Add at least two choices, one per line.");
      return {
        type: "object",
        properties: { choice: { type: "string", enum: choices } },
        required: ["choice"],
        additionalProperties: false,
      };
    }
    return undefined;
  }

  // PDF Output blocks this agent is wired into, that have a template with fields.
  function connectedTemplateFields(node) {
    return state.edges
      .filter((e) => e.from === node.id)
      .map((e) => findNode(e.to))
      .filter((n) => n && isPdfOut(n) && templateFields(n).length)
      .flatMap((n) => templateFields(n));
  }
  // Show or hide an agent's "use template fields" button when its wiring changes.
  function refreshFieldsButton(agentId) {
    const n = findNode(agentId);
    if ((n?.type === "agent" || n?.type === "mcp") && n.data.outputType === "fields") rerenderNode(n);
  }
  function fieldLine(f) {
    if (f.type === "checkbox") return `${f.name}: yes/no`;
    if (f.options?.length) return `${f.name}: ${f.options.join(" | ")}`;
    return `${f.name}: text`;
  }

  // JSON object from a value, also when an AI wrapped it in a ```json code block.
  function parseObject(v) {
    if (v && typeof v === "object" && !Array.isArray(v)) return v;
    if (typeof v !== "string") return null;
    const m = v.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    try {
      const o = JSON.parse(m ? m[1] : v);
      return o && typeof o === "object" && !Array.isArray(o) ? o : null;
    } catch { return null; }
  }
  const has = (flag, node) => (typeof flag === "function" ? flag(node) : !!flag);

  async function api(path, payload) {
    const res = await fetch(path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
    return body;
  }

  function toText(v) {
    if (v === undefined) return "";
    if (typeof v === "string") return v;
    try { return JSON.stringify(v, null, 2); } catch { return String(v); }
  }

  // ---------- Persistence ----------
  let saveTimer;
  function saveNow() {
    clearTimeout(saveTimer);
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...state, view }));
      saveWarned = false;
    } catch {
      if (!saveWarned) flash("This canvas is too big to keep in the browser (large PDFs?). Use Export to save it as a file.", true);
      saveWarned = true;
    }
  }
  let saveWarned = false;
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 200);
  }
  // Don't lose the last few edits if the tab is closed or reloaded right away.
  window.addEventListener("pagehide", saveNow);
  // Older canvases had a separate "Web URL" block; it's now an Input with source "url".
  function migrate(n) {
    if (n.type === "web") return { ...n, type: "input", data: { ...n.data, source: "url" } };
    if (n.type === "review") {
      return migrate({ ...n, type: "feedback", data: { ...n.data, title: n.data?.title === "Review" ? "Feedback" : n.data?.title } });
    }
    if (n.type === "input" && !n.data?.source) return { ...n, data: { ...n.data, source: "text" } };
    // Settings added in newer versions get their default values.
    if (TYPES[n.type]) return { ...n, data: { ...TYPES[n.type].defaults(), ...n.data } };
    return n;
  }
  function load(data) {
    [...pendingFeedback.keys()].forEach(cancelFeedback);
    state = {
      nodes: (data.nodes || []).map(migrate).filter((n) => TYPES[n.type]),
      edges: data.edges || [],
    };
    state.edges = state.edges.filter((e) => findNode(e.from) && findNode(e.to));
    if (data.view) Object.assign(view, data.view);
    results.clear();
    selected = null;
    renderAll();
    save();
  }

  // ---------- Coordinates ----------
  function applyView() {
    world.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.k})`;
    viewport.style.backgroundPosition = `${view.x}px ${view.y}px`;
    viewport.style.backgroundSize = `${22 * view.k}px ${22 * view.k}px`;
  }
  function screenToWorld(clientX, clientY) {
    const r = viewport.getBoundingClientRect();
    return { x: (clientX - r.left - view.x) / view.k, y: (clientY - r.top - view.y) / view.k };
  }
  function portPos(nodeId, side) {
    const el = nodesEl.querySelector(`.node[data-id="${nodeId}"] .port.${side}`);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return screenToWorld(r.left + r.width / 2, r.top + r.height / 2);
  }

  // ---------- Rendering ----------
  function renderAll() {
    nodesEl.innerHTML = "";
    state.nodes.forEach(renderNode);
    applyView();
    renderWires();
  }

  function renderNode(node) {
    const type = TYPES[node.type];
    const el = document.createElement("div");
    el.className = "node";
    el.dataset.id = node.id;
    el.dataset.type = node.type;
    el.style.left = node.x + "px";
    el.style.top = node.y + "px";

    const head = document.createElement("div");
    head.className = "head";
    const kind = document.createElement("span");
    kind.className = "kind";
    kind.textContent = node.type === "input"
      ? { text: "Input", url: "Web URL", pdf: "PDF" }[sourceOf(node)]
      : isPdfOut(node) ? "PDF Output" : type.label;
    if (node.type === "input") el.dataset.source = sourceOf(node);
    if (isPdfOut(node)) el.classList.add("pdf-out");
    const title = document.createElement("input");
    title.className = "title";
    title.value = node.data.title ?? type.label;
    title.placeholder = "Name this block";
    title.title = "Click to rename";
    title.spellcheck = false;
    title.addEventListener("input", () => { node.data.title = title.value; save(); });
    title.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === "Escape") { e.preventDefault(); title.blur(); }
    });
    title.addEventListener("blur", () => {
      if (!title.value.trim()) { title.value = uniqueName(type.label, node.id); node.data.title = title.value; save(); }
    });
    const del = document.createElement("button");
    del.className = "del";
    del.title = "Delete node";
    del.textContent = "×";
    del.addEventListener("click", () => deleteNode(node.id));
    head.append(kind, title, del);
    el.append(head);

    const body = document.createElement("div");
    body.className = "body";
    for (const f of type.fields) {
      if (f.when && !f.when(node)) continue;
      if (f.kind === "pdf") { body.append(renderPdfField(node)); continue; }
      if (f.kind === "template") { body.append(renderTemplateField(node)); continue; }
      if (f.kind === "feedback") { body.append(renderFeedbackField(node)); continue; }
      if (f.kind === "mcpServer") { body.append(renderMcpServerField(node)); continue; }
      if (f.kind === "mcpTools") { body.append(renderMcpToolsField(node)); continue; }
      if (f.kind === "templateFieldsButton") {
        const fields = connectedTemplateFields(node);
        if (!fields.length) continue;
        const row = document.createElement("div");
        row.className = "row";
        const b = Object.assign(document.createElement("button"), { type: "button", textContent: "Use the fields of the connected PDF template" });
        b.addEventListener("click", () => {
          node.data.outputFields = [...new Map(fields.map((f) => [f.name, f])).values()].map(fieldLine).join("\n");
          results.delete(node.id);
          rerenderNode(node);
          save();
        });
        row.append(b);
        body.append(row);
        continue;
      }
      const label = document.createElement("label");
      label.textContent = f.label;
      let input;
      if (f.kind === "checkbox") {
        const row = document.createElement("label");
        row.className = "check";
        const box = document.createElement("input");
        box.type = "checkbox";
        box.checked = node.data[f.key] ?? !!f.default;
        box.addEventListener("change", () => { node.data[f.key] = box.checked; save(); renderWires(); });
        row.append(box, document.createTextNode(" " + f.label));
        body.append(row);
        continue;
      }
      if (f.kind === "text") {
        input = document.createElement("input");
        input.type = "text";
        input.className = "field";
        input.spellcheck = false;
        if (f.placeholder) input.placeholder = f.placeholder;
        input.addEventListener("input", () => { node.data[f.key] = input.value; save(); });
      } else if (f.kind === "select") {
        input = document.createElement("select");
        for (const o of f.options) {
          const [value, text] = Array.isArray(o) ? o : [o, o];
          input.add(new Option(text, value));
        }
        input.addEventListener("change", () => {
          node.data[f.key] = input.value;
          save();
          if (f.rerender) changedShape(node);
        });
      } else {
        input = document.createElement("textarea");
        input.rows = f.rows || 3;
        if (f.placeholder) input.placeholder = f.placeholder;
        input.spellcheck = f.kind !== "code";
        if (f.kind === "code") input.className = "code";
        input.addEventListener("input", () => { node.data[f.key] = input.value; save(); });
        input.addEventListener("keydown", (e) => {
          if (f.kind === "code" && e.key === "Tab") {
            e.preventDefault();
            input.setRangeText("  ", input.selectionStart, input.selectionEnd, "end");
            node.data[f.key] = input.value; save();
          }
        });
        // Textarea resize changes port positions of nothing, but keeps wires tidy if layout shifts.
        new ResizeObserver(renderWires).observe(input);
      }
      input.value = node.data[f.key] ?? "";
      if (f.kind === "select" && input.selectedIndex < 0) input.selectedIndex = 0;
      body.append(label, input);
    }
    const helpText = typeof type.help === "function" ? type.help(node) : type.help;
    if (helpText) {
      const help = document.createElement("div");
      help.className = "help";
      help.textContent = helpText;
      body.append(help);
    }
    const noResult = node.type === "memory" || (node.type === "input" && sourceOf(node) === "text");
    if (!noResult) {
      const res = document.createElement("div");
      res.className = "result";
      body.append(res);
    }
    el.append(body);

    if (has(type.hasIn, node)) {
      const p = document.createElement("div");
      p.className = "port in";
      p.title = "Input";
      el.append(p);
    }
    if (has(type.hasOut, node)) {
      const p = document.createElement("div");
      p.className = "port out";
      p.title = "Output: drag to connect";
      p.addEventListener("pointerdown", (e) => startWire(e, node.id));
      el.append(p);
    }

    head.addEventListener("pointerdown", (e) => {
      if (e.target === title || e.target === del) return; // click the name to rename it
      startNodeDrag(e, node);
    });
    el.addEventListener("pointerdown", () => select("node", node.id));
    head.addEventListener("dblclick", (e) => { e.stopPropagation(); title.focus(); title.select(); });

    nodesEl.append(el);
    updateNodeResult(node.id);
  }

  // Re-draw one block in place (e.g. after its source changes which fields it shows).
  function rerenderNode(node) {
    nodesEl.querySelector(`.node[data-id="${node.id}"]`)?.remove();
    renderNode(node);
    if (selected?.kind === "node" && selected.id === node.id) select("node", node.id);
    renderWires();
  }
  // A block's ports may have changed: drop wires that no longer have a port to attach to.
  function changedShape(node) {
    const type = TYPES[node.type];
    const before = state.edges.length;
    state.edges = state.edges.filter((e) =>
      (e.to !== node.id || has(type.hasIn, node)) && (e.from !== node.id || has(type.hasOut, node)));
    if (state.edges.length < before) flash("Removed wires that this block no longer accepts.");
    results.delete(node.id);
    rerenderNode(node);
    save();
  }

  function renderPdfField(node) {
    const box = document.createElement("div");
    box.className = "pdf-box";
    const file = document.createElement("input");
    file.type = "file";
    file.accept = "application/pdf,.pdf";
    file.hidden = true;
    file.addEventListener("change", () => { if (file.files[0]) loadPdf(node, file.files[0]); file.value = ""; });
    const pick = document.createElement("button");
    pick.type = "button";
    pick.addEventListener("click", () => file.click());
    const info = document.createElement("div");
    info.className = "pdf-info";
    if (node.data.pdfStatus) {
      info.textContent = node.data.pdfStatus;
      pick.textContent = "Choose PDF…";
    } else if (node.data.pdfName) {
      const chars = (node.data.pdfText || "").length.toLocaleString();
      info.textContent = `📄 ${node.data.pdfName} · ${node.data.pdfPages} page${node.data.pdfPages === 1 ? "" : "s"} · ${chars} characters`;
      pick.textContent = "Replace…";
    } else {
      info.textContent = "No file yet. Choose one, or drop a PDF onto the canvas.";
      pick.textContent = "Choose PDF…";
    }
    box.append(info, pick, file);
    return box;
  }

  function renderTemplateField(node) {
    const box = document.createElement("div");
    box.className = "pdf-box";
    const label = Object.assign(document.createElement("label"), { textContent: "Template PDF (optional)" });
    const file = document.createElement("input");
    file.type = "file";
    file.accept = "application/pdf,.pdf";
    file.hidden = true;
    file.addEventListener("change", () => { if (file.files[0]) loadTemplate(node, file.files[0]); file.value = ""; });
    const info = document.createElement("div");
    info.className = "pdf-info";
    const buttons = document.createElement("div");
    buttons.className = "row";
    const button = (text, action) => {
      const b = Object.assign(document.createElement("button"), { type: "button", textContent: text });
      b.addEventListener("click", action);
      buttons.append(b);
    };
    const t = node.data.template;
    if (node.data.templateStatus) {
      info.textContent = node.data.templateStatus;
    } else if (t) {
      const fields = t.fields || [];
      info.textContent = `📄 ${t.name} · ${t.pages} page${t.pages === 1 ? "" : "s"} · ` + (fields.length
        ? `${fields.length} fillable field${fields.length === 1 ? "" : "s"}: ${fields.map((f) => f.name).join(", ")}`
        : "no fillable fields, so it's used as the page background");
      button("Replace…", () => file.click());
      const view = Object.assign(document.createElement("a"), {
        href: `/files/templates/${t.id}.pdf`, target: "_blank", rel: "noopener", textContent: "View",
      });
      view.className = "button";
      buttons.append(view);
      button("Remove", () => { delete node.data.template; changedShape(node); });
    } else {
      info.textContent = "None: a plain page is used. Choose a PDF, or drop one on this block.";
    }
    if (!t) button("Choose template…", () => file.click());
    box.append(label, info, buttons, file);
    return box;
  }

  async function loadTemplate(node, file) {
    if (file.size > 25 * 1024 * 1024) return flash("That PDF is larger than 25 MB.", true);
    node.data.templateStatus = `Reading ${file.name}…`;
    rerenderNode(node);
    try {
      node.data.template = await api("/api/template", { name: file.name, data: await readAsBase64(file) });
      const n = node.data.template.fields.length;
      flash(n ? `Template has ${n} fillable field${n === 1 ? "" : "s"}.` : "Template saved; its pages will be the background.");
    } catch (err) {
      flash(err.message, true);
    }
    delete node.data.templateStatus;
    if (findNode(node.id)) { results.delete(node.id); rerenderNode(node); save(); }
    state.edges.filter((e) => e.to === node.id).forEach((e) => refreshFieldsButton(e.from));
  }

  // Several inputs are labeled with the name of the block they came from, so an agent
  // can tell e.g. "Job description" and "My resume" apart.
  function joinInputs(inputs, byName = {}) {
    const names = Object.keys(byName);
    if (inputs.length > 1 && names.length === inputs.length) {
      return names.map((n) => `## ${n || "Input"}\n${toText(byName[n])}`).join("\n\n");
    }
    return inputs.map(toText).join("\n\n");
  }

  // ---------- Feedback block: the flow pauses, you give feedback, it learns ----------
  function feedbackItems(inputs) {
    let value = inputs.length === 1 ? inputs[0] : null;
    if (inputs.length > 1) {
      const objs = inputs.map(parseObject);
      value = objs.every(Boolean) ? Object.assign({}, ...objs) : inputs;
    }
    const obj = parseObject(value);
    const info = [];   // single values: shown, always passed on
    const groups = []; // lists: one row per item to keep or drop
    const itemsOf = (v) => (Array.isArray(v) ? v : String(v ?? "").split("\n"))
      .map((x) => (typeof x === "string" ? x.replace(/^\s*([-*•]|\d+[.)])\s+/, "").trim() : toText(x)))
      .filter(Boolean);
    if (obj) {
      for (const [key, v] of Object.entries(obj)) {
        if (Array.isArray(v)) groups.push({ key, items: itemsOf(v) });
        else info.push({ key, value: v });
      }
    } else {
      groups.push({ key: "items", items: value == null ? [] : itemsOf(Array.isArray(value) ? value : toText(value)), plain: true });
    }
    return { info, groups };
  }

  function waitForFeedback(node, inputs) {
    const { info, groups } = feedbackItems(inputs);
    return new Promise((resolve, reject) => {
      pendingFeedback.set(node.id, { info, groups, comments: new Map(), resolve, reject });
      rerenderNode(node);
      flash(`Waiting for your feedback in "${node.data.title || "Feedback"}": keep or drop items, say why, then Continue.`);
      nodesEl.querySelector(`.node[data-id="${node.id}"]`)?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    });
  }

  const prettyKey = (k) => String(k).replace(/[_-]+/g, " ").replace(/^\w/, (c) => c.toUpperCase());
  const commentKey = (group, item) => `${group}\u0000${item}`;

  // Which AI blocks get this Feedback block's lessons.
  function reaches(from, to) {
    const seen = new Set();
    const stack = [from];
    while (stack.length) {
      const cur = stack.pop();
      if (cur === to) return true;
      if (seen.has(cur)) continue;
      seen.add(cur);
      state.edges.filter((e) => e.from === cur).forEach((e) => stack.push(e.to));
    }
    return false;
  }
  function teaches(fb, id) {
    const target = findNode(id);
    if (!target || !["agent", "mcp"].includes(target.type)) return false;
    if (!fb.data.lessons?.length || fb.data.teach === "off") return false;
    return fb.data.teach === "all" || reaches(fb.id, id) || reaches(id, fb.id);
  }
  function lessonsFor(id) {
    return state.nodes.filter((n) => n.type === "feedback" && teaches(n, id)).map((fb) =>
      `Lessons learned from my earlier feedback ("${fb.data.title || "Feedback"}"). Follow them:\n` +
      fb.data.lessons.map((l) => `- ${l}`).join("\n"));
  }

  const LEARN_INSTRUCTIONS = `You keep a short list of lessons about one person's preferences. They come from the feedback the person gives on items an AI produced for them (for example key values taken from a job description, or suggested resume bullets). Update the list using the newest feedback.

Rules:
- Comments and overall feedback are strong evidence. Facts the person states about themselves ("I never used Kotlin") become lessons.
- An item dropped without a comment is weak evidence: only turn it into a lesson when earlier feedback dropped the same kind of item too.
- Items the person keeps again and again can become a lesson about what they value.
- Skip things that only matter for this one case (a single company, a date, a one-off request).
- Keep the current lessons unless the new feedback contradicts them; then rewrite or remove them. Merge duplicates.
- Each lesson is one short, concrete sentence an AI assistant can follow, written as an instruction. At most 20.
Return the complete updated list.`;

  async function learnFromFeedback(node, event) {
    node.data.history = [...(node.data.history || []), event].slice(-20);
    learning.add(node.id);
    rerenderNode(node);
    save();
    try {
      const body = await api("/api/agent", {
        instructions: LEARN_INSTRUCTIONS,
        effort: "medium",
        memory: [],
        input: JSON.stringify({
          feedback_block: node.data.title || "Feedback",
          current_lessons: node.data.lessons || [],
          earlier_feedback: node.data.history.slice(-9, -1),
          newest_feedback: event,
        }, null, 2),
        schema: { type: "object", additionalProperties: false, required: ["lessons"],
          properties: { lessons: { type: "array", items: { type: "string" } } } },
      });
      const before = new Set(node.data.lessons || []);
      node.data.lessons = (body.output?.lessons || []).map((l) => String(l).trim()).filter(Boolean).slice(0, 20);
      const added = node.data.lessons.filter((l) => !before.has(l)).length;
      flash(added ? `Learned ${added} new lesson${added === 1 ? "" : "s"} from your feedback.` : "Feedback saved. Nothing new to learn this time.");
    } catch (err) {
      flash(`Couldn't learn from that feedback: ${err.message}`, true);
    } finally {
      learning.delete(node.id);
      rerenderNode(node);
      save();
    }
  }

  function renderFeedbackField(node) {
    const box = document.createElement("div");
    box.className = "review-box";
    const pending = pendingFeedback.get(node.id);
    if (pending) box.append(renderFeedbackForm(node, pending));
    else box.append(Object.assign(document.createElement("div"), { className: "pdf-info",
      textContent: "When the flow runs, the incoming items show up here. Keep or drop each one and say why: the block learns from it." }));
    box.append(renderLessons(node));
    return box;
  }

  function renderFeedbackForm(node, pending) {
    const form = document.createElement("div");
    form.className = "review-box";
    node.data.picks ||= {};
    for (const { key, value } of pending.info) {
      const row = document.createElement("div");
      row.className = "review-info";
      row.append(Object.assign(document.createElement("b"), { textContent: prettyKey(key) + ": " }), document.createTextNode(toText(value)));
      form.append(row);
    }
    for (const group of pending.groups) {
      const remembered = node.data.picks[group.key];
      const head = document.createElement("div");
      head.className = "review-head";
      head.append(Object.assign(document.createElement("span"), { textContent: group.plain ? "Items" : prettyKey(group.key) }));
      const boxes = [];
      for (const [text, pick] of [["Keep all", true], ["Drop all", false]]) {
        const b = Object.assign(document.createElement("button"), { type: "button", textContent: text });
        b.addEventListener("click", () => boxes.forEach((cb) => { cb.checked = pick; }));
        head.append(b);
      }
      form.append(head);
      if (!group.items.length) form.append(Object.assign(document.createElement("div"), { className: "help", textContent: "(none)" }));
      for (const item of group.items) {
        const wrap = document.createElement("div");
        wrap.className = "fb-item";
        const row = document.createElement("label");
        row.className = "check review-item";
        // Kept by default, unless you dropped it last time.
        const cb = Object.assign(document.createElement("input"), { type: "checkbox",
          checked: remembered ? remembered.includes(item) || !(node.data.dropped?.[group.key] || []).includes(item) : true });
        cb.dataset.group = group.key;
        cb.dataset.item = item;
        boxes.push(cb);
        const say = Object.assign(document.createElement("button"), { type: "button", className: "fb-say", textContent: "💬", title: "Say why (the block learns from this)" });
        const why = Object.assign(document.createElement("input"), { type: "text", className: "fb-why",
          placeholder: "Why? e.g. I never used this / always include this", value: pending.comments.get(commentKey(group.key, item)) || "" });
        why.hidden = !why.value;
        why.addEventListener("input", () => pending.comments.set(commentKey(group.key, item), why.value));
        say.addEventListener("click", (e) => { e.preventDefault(); why.hidden = !why.hidden; if (!why.hidden) why.focus(); });
        row.append(cb, Object.assign(document.createElement("span"), { textContent: item }));
        wrap.append(row, say, why);
        form.append(wrap);
      }
    }
    form.append(Object.assign(document.createElement("label"), { textContent: "Overall feedback (optional)" }));
    const note = Object.assign(document.createElement("textarea"), { rows: 2, value: pending.note || "",
      placeholder: "e.g. Too many soft skills. Always mention my Kafka work." });
    note.addEventListener("input", () => { pending.note = note.value; });
    form.append(note);

    const row = document.createElement("div");
    row.className = "row";
    const go = Object.assign(document.createElement("button"), { type: "button", textContent: "Continue ▶", className: "primary" });
    const stop = Object.assign(document.createElement("button"), { type: "button", textContent: "Cancel" });
    go.addEventListener("click", () => {
      const out = {};
      const event = { at: new Date().toISOString(), kept: {}, dropped: {}, comments: [], overall: (pending.note || "").trim() };
      for (const { key, value } of pending.info) out[key] = value;
      node.data.dropped ||= {};
      for (const group of pending.groups) {
        const cbs = [...form.querySelectorAll("input[type=checkbox]")].filter((cb) => cb.dataset.group === group.key);
        const kept = cbs.filter((cb) => cb.checked).map((cb) => cb.dataset.item);
        const dropped = cbs.filter((cb) => !cb.checked).map((cb) => cb.dataset.item);
        node.data.picks[group.key] = kept;
        node.data.dropped[group.key] = dropped;
        out[group.key] = kept;
        event.kept[group.key] = kept;
        event.dropped[group.key] = dropped;
        for (const item of group.items) {
          const c = (pending.comments.get(commentKey(group.key, item)) || "").trim();
          if (c) event.comments.push({ list: group.key, item, kept: kept.includes(item), comment: c });
        }
      }
      // Comments go on to the next blocks too, so this run already uses them.
      const lines = event.comments.map((c) => `- On "${c.item}" (${c.kept ? "kept" : "dropped"}): ${c.comment}`);
      if (event.overall) lines.unshift(event.overall);
      if (lines.length) out.feedback = lines.join("\n");
      pendingFeedback.delete(node.id);
      save();
      rerenderNode(node);
      const plain = pending.groups.length === 1 && pending.groups[0].plain && !out.feedback;
      pending.resolve(plain ? out.items : out);
      learnFromFeedback(node, event);
    });
    stop.addEventListener("click", () => {
      pendingFeedback.delete(node.id);
      rerenderNode(node);
      pending.reject(new Error("Cancelled. Nothing after this block was run."));
    });
    row.append(go, stop);
    form.append(row);
    return form;
  }

  function renderLessons(node) {
    const box = document.createElement("div");
    box.className = "lessons";
    const lessons = node.data.lessons || [];
    const head = document.createElement("div");
    head.className = "review-head";
    head.append(Object.assign(document.createElement("span"), {
      textContent: learning.has(node.id) ? "Learning from your feedback…" : `What it has learned (${lessons.length})` }));
    if (lessons.length) {
      const forget = Object.assign(document.createElement("button"), { type: "button", textContent: "Forget all" });
      forget.addEventListener("click", () => {
        if (!confirm("Forget everything this block has learned?")) return;
        node.data.lessons = [];
        node.data.history = [];
        node.data.picks = {};
        node.data.dropped = {};
        rerenderNode(node);
        save();
      });
      head.append(forget);
    }
    box.append(head);
    if (!lessons.length && !learning.has(node.id)) {
      box.append(Object.assign(document.createElement("div"), { className: "help", textContent: "Nothing yet. Lessons appear here after your first feedback." }));
    }
    lessons.forEach((lesson, i) => {
      const row = document.createElement("div");
      row.className = "lesson";
      const text = Object.assign(document.createElement("span"), { textContent: lesson, title: "Click to edit" });
      text.contentEditable = "plaintext-only";
      text.addEventListener("blur", () => {
        const v = text.textContent.trim();
        if (v === lesson) return;
        node.data.lessons = v ? node.data.lessons.map((l, j) => (j === i ? v : l)) : node.data.lessons.filter((_, j) => j !== i);
        rerenderNode(node);
        save();
      });
      text.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); text.blur(); } });
      const del = Object.assign(document.createElement("button"), { type: "button", textContent: "×", title: "Forget this lesson" });
      del.addEventListener("click", () => { node.data.lessons = node.data.lessons.filter((_, j) => j !== i); rerenderNode(node); save(); });
      row.append(text, del);
      box.append(row);
    });
    const add = Object.assign(document.createElement("input"), { type: "text", className: "fb-why", placeholder: "+ Add a lesson yourself and press Enter" });
    add.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || !add.value.trim()) return;
      node.data.lessons = [...(node.data.lessons || []), add.value.trim()];
      rerenderNode(node);
      save();
    });
    box.append(add);
    const users = state.nodes.filter((n) => node.data.lessons?.length && teaches(node, n.id)).map((n) => n.data.title || n.type);
    if (lessons.length) {
      box.append(Object.assign(document.createElement("div"), { className: "help",
        textContent: users.length ? `Used by: ${users.join(", ")}` : "No AI block uses these right now. Connect this block to one, or choose \"Every AI block\" below." }));
    }
    return box;
  }

  function cancelFeedback(id) {
    const pending = pendingFeedback.get(id);
    if (!pending) return;
    pendingFeedback.delete(id);
    pending.reject(new Error("Cancelled."));
  }

  // ---------- MCP block fields ----------
  let mcpList = null;        // { servers: [{ name, status, tools }] }
  let mcpLoading = null;     // Promise while loading
  let mcpError = "";
  function loadMcpList(refresh = false) {
    if (mcpLoading) return mcpLoading;
    mcpLoading = api("/api/mcp/list", { refresh })
      .then((list) => { mcpList = list; mcpError = ""; })
      .catch((err) => { mcpError = err.message; })
      .finally(() => {
        mcpLoading = null;
        state.nodes.filter((n) => n.type === "mcp").forEach(rerenderNode);
      });
    return mcpLoading;
  }

  // Tool names that only look at things. Everything else is treated as able to make changes.
  const READ_TOOL = /^(get|read|list|search|find|fetch|query|view|show|describe|export|download|lookup|retrieve|count|check|status|whoami|me)(_|-|[A-Z]|$)/i;
  const isReadTool = (name) => READ_TOOL.test(name) || /(_|^)(get|read|list|search|fetch)(_|$)/i.test(name);

  // Imported flows can't know your app's exact name or tool names, so an MCP block may carry
  // hints: appHint (a pattern for the app name, e.g. "google.*doc") and toolsPreset ("read" or "all").
  // They're applied once, when the list of apps has loaded.
  function applyMcpPresets(node) {
    if (!mcpList) return;
    const servers = mcpList.servers;
    if (!node.data.server && node.data.appHint) {
      let re;
      try { re = new RegExp(node.data.appHint, "i"); } catch { re = null; }
      const match = re && (servers.find((s) => re.test(s.name) && s.status === "connected") || servers.find((s) => re.test(s.name)));
      if (match) node.data.server = match.name;
    }
    const srv = servers.find((s) => s.name === node.data.server);
    if (srv?.tools?.length && node.data.toolsPreset && !(node.data.tools || []).length) {
      node.data.tools = srv.tools.filter(node.data.toolsPreset === "all" ? () => true : isReadTool);
      delete node.data.toolsPreset;
      delete node.data.appHint;
      save();
    }
  }

  function renderMcpServerField(node) {
    const box = document.createElement("div");
    box.className = "mcp-box";
    box.append(Object.assign(document.createElement("label"), { textContent: "App (MCP server)" }));
    const row = document.createElement("div");
    row.className = "row";
    const select = document.createElement("select");
    const refresh = Object.assign(document.createElement("button"), { type: "button", textContent: "↻", title: "Reload the list of apps" });
    refresh.addEventListener("click", () => loadMcpList(true));
    row.append(select, refresh);
    box.append(row);
    const note = Object.assign(document.createElement("div"), { className: "help" });

    if (!mcpList) {
      select.add(new Option(mcpLoading || !mcpError ? "Loading apps…" : "Couldn't load apps", ""));
      select.disabled = true;
      note.textContent = mcpError;
      if (!mcpLoading && !mcpError) loadMcpList();
    } else {
      const servers = mcpList.servers;
      applyMcpPresets(node);
      select.add(new Option(servers.length ? "Choose an app…" : "No MCP servers set up", ""));
      const dot = (st) => (st === "connected" ? "● " : "○ ");
      for (const srv of servers) select.add(new Option(`${dot(srv.status)}${srv.name}${srv.status === "connected" ? "" : ` (${srv.status})`}`, srv.name));
      if (node.data.server && !servers.some((s) => s.name === node.data.server)) {
        select.add(new Option(`${node.data.server} (not found)`, node.data.server));
      }
      select.value = node.data.server || "";
      const current = servers.find((s) => s.name === node.data.server);
      if (!servers.length) {
        note.textContent = "Add one in a terminal, e.g. claude mcp add --scope user …, or put an mcp.json in the app's folder. Then click ↻.";
      } else if (current && current.status === "needs-auth") {
        note.textContent = `Sign in first: run  claude mcp login "${current.name}"  in a terminal, then click ↻.`;
      } else if (current && current.status !== "connected") {
        note.textContent = `This app isn't connected (${current.status}). Check it with  claude mcp list , then click ↻.`;
      }
      select.addEventListener("change", () => {
        node.data.server = select.value;
        const srv = servers.find((s) => s.name === select.value);
        node.data.tools = (srv?.tools || []).filter(isReadTool); // start with only the reading tools
        // A block still named "MCP" takes the app's name.
        if (!node.data.title || /^MCP( app)?( \d+)?$/.test(node.data.title)) node.data.title = uniqueName(select.value || "MCP", node.id);
        results.delete(node.id);
        rerenderNode(node);
        save();
      });
    }
    if (note.textContent) box.append(note);
    return box;
  }

  const mcpToolFilter = new Map(); // nodeId -> filter text, kept while the block re-renders
  function renderMcpToolsField(node) {
    const box = document.createElement("div");
    box.className = "mcp-box";
    const srv = mcpList?.servers.find((s) => s.name === node.data.server);
    const tools = srv?.tools || [];
    const chosen = new Set(node.data.tools || []);
    box.append(Object.assign(document.createElement("label"), { textContent: `Tools it may use (${chosen.size} of ${tools.length})` }));
    if (!srv) return box;
    if (!tools.length) {
      box.append(Object.assign(document.createElement("div"), { className: "help", textContent: "This app has no tools available right now." }));
      return box;
    }
    const list = document.createElement("div");
    list.className = "tool-list";
    if (tools.length > 8) {
      const filter = Object.assign(document.createElement("input"), { type: "search", className: "tool-filter",
        placeholder: `Filter ${tools.length} tools…`, value: mcpToolFilter.get(node.id) || "" });
      const apply = () => {
        const q = filter.value.trim().toLowerCase();
        mcpToolFilter.set(node.id, filter.value);
        for (const row of list.children) row.hidden = !!q && !row.dataset.tool.toLowerCase().includes(q);
      };
      filter.addEventListener("input", apply);
      queueMicrotask(apply);
      box.append(filter);
    }
    for (const t of tools) {
      const row = document.createElement("label");
      row.className = "check";
      row.dataset.tool = t;
      const cb = Object.assign(document.createElement("input"), { type: "checkbox", checked: chosen.has(t) });
      cb.addEventListener("change", () => {
        const set = new Set(node.data.tools || []);
        cb.checked ? set.add(t) : set.delete(t);
        node.data.tools = tools.filter((x) => set.has(x));
        rerenderNode(node);
        save();
      });
      row.append(cb, document.createTextNode(" " + t));
      if (!isReadTool(t)) row.append(Object.assign(document.createElement("span"), { className: "changes", textContent: "can change things" }));
      list.append(row);
    }
    const quick = document.createElement("div");
    quick.className = "row";
    const set = (pick) => () => { node.data.tools = tools.filter(pick); rerenderNode(node); save(); };
    for (const [text, pick] of [["Read only", isReadTool], ["All", () => true], ["None", () => false]]) {
      const b = Object.assign(document.createElement("button"), { type: "button", textContent: text });
      b.addEventListener("click", set(pick));
      quick.append(b);
    }
    box.append(list, quick);
    return box;
  }

  function readAsBase64(file) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).split(",")[1] || "");
      r.onerror = () => reject(new Error("Couldn't read that file."));
      r.readAsDataURL(file);
    });
  }

  async function loadPdf(node, file) {
    if (file.size > 25 * 1024 * 1024) return flash("That PDF is larger than 25 MB.", true);
    node.data.pdfStatus = `Reading ${file.name}…`;
    rerenderNode(node);
    try {
      const { text, pages } = await api("/api/pdf", { name: file.name, data: await readAsBase64(file) });
      Object.assign(node.data, { pdfName: file.name, pdfText: text, pdfPages: pages });
      delete node.data.pdfStatus;
      results.delete(node.id);
      flash(`Read ${file.name}: ${pages} page${pages === 1 ? "" : "s"}.`);
    } catch (err) {
      delete node.data.pdfStatus;
      flash(err.message, true);
    }
    if (findNode(node.id)) { rerenderNode(node); save(); }
  }

  function updateNodeResult(id) {
    const el = nodesEl.querySelector(`.node[data-id="${id}"]`);
    if (!el) return;
    const res = el.querySelector(".result");
    const r = results.get(id);
    el.classList.toggle("done", !!r && !r.error && !r.running);
    el.classList.toggle("failed", !!r?.error);
    el.classList.toggle("running", !!r?.running);
    if (!res) return;
    res.classList.remove("filled", "error");
    el.classList.toggle("waiting", pendingFeedback.has(id));
    if (pendingFeedback.has(id)) {
      res.textContent = "Waiting for your feedback above, then press Continue.";
    } else if (!r || r.running) {
      res.textContent = r?.running ? "Running…" : "No result yet. Press ▶ Run flow.";
    } else if (r.error) {
      res.textContent = r.error;
      res.classList.add("error");
    } else if (r.value?.__pdf) {
      res.textContent = "";
      res.classList.add("filled");
      const v = r.value;
      const head = document.createElement("div");
      head.textContent = `📄 ${v.fileName} · ${v.pages} page${v.pages === 1 ? "" : "s"}` +
        (v.mode === "form" ? ` · ${v.filled} field${v.filled === 1 ? "" : "s"} filled` : "");
      const links = document.createElement("div");
      links.className = "row";
      links.append(
        Object.assign(document.createElement("a"), { href: v.url, target: "_blank", rel: "noopener", textContent: "Open PDF", className: "button" }),
        Object.assign(document.createElement("a"), { href: v.url + "?download", download: v.fileName, textContent: "Download", className: "button" }),
      );
      const where = Object.assign(document.createElement("div"), { className: "help", textContent: `Saved on this computer: ${v.savedTo}` });
      res.append(head, links, where);
      for (const w of v.warnings || []) res.append(Object.assign(document.createElement("div"), { className: "warn", textContent: "⚠ " + w }));
    } else {
      res.textContent = toText(r.value) || "(empty)";
      res.classList.add("filled");
      const info = mcpRunInfo.get(id);
      if (info) {
        const parts = [];
        parts.push(info.used?.length ? `Used: ${info.used.join(", ")}` : "No tools used");
        if (info.blocked?.length) parts.push(`Blocked (not ticked): ${info.blocked.join(", ")}`);
        res.append(Object.assign(document.createElement("div"), { className: "help tools-used", textContent: parts.join(" · ") }));
      }
    }
  }

  function bezier(a, b) {
    const dx = Math.max(40, Math.abs(b.x - a.x) * 0.5);
    return `M ${a.x} ${a.y} C ${a.x + dx} ${a.y}, ${b.x - dx} ${b.y}, ${b.x} ${b.y}`;
  }

  function renderWires() {
    wiresSvg.innerHTML = "";
    for (const edge of state.edges) {
      const a = portPos(edge.from, "out");
      const b = portPos(edge.to, "in");
      if (!a || !b) continue;
      const d = bezier(a, b);
      const vis = document.createElementNS(SVG_NS, "path");
      vis.setAttribute("d", d);
      if (selected?.kind === "edge" && selected.id === edge.id) vis.classList.add("selected");
      if (results.get(edge.to)?.running) vis.classList.add("active");
      if (findNode(edge.from)?.type === "memory") vis.classList.add("memory");
      const hit = document.createElementNS(SVG_NS, "path");
      hit.setAttribute("d", d);
      hit.classList.add("hit");
      hit.dataset.edge = edge.id;
      hit.addEventListener("pointerdown", (e) => { e.stopPropagation(); select("edge", edge.id); });
      wiresSvg.append(vis, hit);
    }
  }

  function select(kind, id) {
    selected = kind ? { kind, id } : null;
    nodesEl.querySelectorAll(".node").forEach((el) =>
      el.classList.toggle("selected", kind === "node" && el.dataset.id === id));
    renderWires();
  }

  // ---------- Mutations ----------
  function addNode(type, pos, overrides = {}) {
    const node = { id: uid(), type, x: Math.round(pos.x), y: Math.round(pos.y), data: { ...TYPES[type].defaults(), ...overrides } };
    node.data.title = uniqueName(overrides.title || TYPES[type].label);
    state.nodes.push(node);
    renderNode(node);
    renderWires();
    select("node", node.id);
    save();
    const t = nodesEl.querySelector(`.node[data-id="${node.id}"] .title`);
    t?.focus();
    t?.select();
    return node;
  }
  function uniqueName(base, exceptId) {
    const taken = new Set(state.nodes.filter((n) => n.id !== exceptId).map((n) => (n.data.title || "").trim()));
    if (!taken.has(base)) return base;
    let i = 2;
    while (taken.has(`${base} ${i}`)) i++;
    return `${base} ${i}`;
  }
  function deleteNode(id) {
    cancelFeedback(id);
    state.nodes = state.nodes.filter((n) => n.id !== id);
    state.edges = state.edges.filter((e) => e.from !== id && e.to !== id);
    results.delete(id);
    nodesEl.querySelector(`.node[data-id="${id}"]`)?.remove();
    selected = null;
    renderWires();
    save();
  }
  function deleteEdge(id) {
    const edge = state.edges.find((e) => e.id === id);
    state.edges = state.edges.filter((e) => e.id !== id);
    if (edge) refreshFieldsButton(edge.from);
    selected = null;
    renderWires();
    save();
  }
  function wouldCycle(from, to) {
    // Adding from->to makes a cycle if `from` is reachable from `to`.
    const stack = [to];
    const seen = new Set();
    while (stack.length) {
      const cur = stack.pop();
      if (cur === from) return true;
      if (seen.has(cur)) continue;
      seen.add(cur);
      state.edges.filter((e) => e.from === cur).forEach((e) => stack.push(e.to));
    }
    return false;
  }
  function addEdge(from, to) {
    if (from === to) return flash("A node can't connect to itself.", true);
    if (state.edges.some((e) => e.from === from && e.to === to)) return;
    if (wouldCycle(from, to)) return flash("That connection would create a loop.", true);
    state.edges.push({ id: uid(), from, to });
    refreshFieldsButton(from);
    renderWires();
    save();
  }

  // ---------- Interactions ----------
  function startNodeDrag(e, node) {
    e.preventDefault();
    e.stopPropagation();
    select("node", node.id);
    const el = nodesEl.querySelector(`.node[data-id="${node.id}"]`);
    const start = screenToWorld(e.clientX, e.clientY);
    const ox = node.x, oy = node.y;
    const move = (ev) => {
      const p = screenToWorld(ev.clientX, ev.clientY);
      node.x = Math.round(ox + p.x - start.x);
      node.y = Math.round(oy + p.y - start.y);
      el.style.left = node.x + "px";
      el.style.top = node.y + "px";
      renderWires();
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      save();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  function startWire(e, fromId) {
    e.preventDefault();
    e.stopPropagation();
    const a = portPos(fromId, "out");
    const temp = document.createElementNS(SVG_NS, "path");
    temp.classList.add("temp");
    wiresSvg.append(temp);
    let target = null;
    const move = (ev) => {
      temp.setAttribute("d", bezier(a, screenToWorld(ev.clientX, ev.clientY)));
      const hovered = document.elementFromPoint(ev.clientX, ev.clientY);
      const port = hovered?.closest?.(".port.in") || hovered?.closest?.(".node")?.querySelector(".port.in");
      if (target && target !== port) target.classList.remove("target");
      target = port || null;
      target?.classList.add("target");
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      temp.remove();
      if (target) {
        target.classList.remove("target");
        addEdge(fromId, target.closest(".node").dataset.id);
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  }

  // Pan the canvas by dragging empty space.
  viewport.addEventListener("pointerdown", (e) => {
    if (e.target !== viewport && e.target !== world && e.target !== wiresSvg && e.target !== nodesEl) return;
    hideMenu();
    select(null);
    if (document.activeElement && document.activeElement !== document.body) document.activeElement.blur();
    const sx = e.clientX, sy = e.clientY, ox = view.x, oy = view.y;
    viewport.classList.add("panning");
    const move = (ev) => { view.x = ox + ev.clientX - sx; view.y = oy + ev.clientY - sy; applyView(); };
    const up = () => {
      viewport.classList.remove("panning");
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      save();
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  });

  // Zoom around the cursor.
  function canScroll(el) {
    for (; el && el !== viewport; el = el.parentElement) {
      if (el.scrollHeight <= el.clientHeight + 1) continue;
      const oy = getComputedStyle(el).overflowY;
      if (oy !== "auto" && oy !== "scroll") continue;
      return true; // never zoom while the pointer is over something that scrolls
    }
    return false;
  }
  viewport.addEventListener("wheel", (e) => {
    // Let anything inside a block that can scroll (text areas, results, the tool list…) scroll.
    if (!e.ctrlKey && canScroll(e.target)) return;
    e.preventDefault();
    const before = screenToWorld(e.clientX, e.clientY);
    view.k = Math.min(2, Math.max(0.25, view.k * Math.exp(-e.deltaY * 0.0015)));
    const r = viewport.getBoundingClientRect();
    view.x = e.clientX - r.left - before.x * view.k;
    view.y = e.clientY - r.top - before.y * view.k;
    applyView();
    save();
  }, { passive: false });

  // ---------- Right-click menus ----------
  // items: { label, action, danger? } | "-" (separator) | { header }
  function showMenu(clientX, clientY, items) {
    menu.innerHTML = "";
    for (const item of items) {
      if (item === "-") {
        menu.append(Object.assign(document.createElement("div"), { className: "sep" }));
      } else if (item.header) {
        menu.append(Object.assign(document.createElement("div"), { className: "header", textContent: item.header }));
      } else {
        const b = document.createElement("button");
        b.textContent = item.label;
        if (item.danger) b.classList.add("danger");
        b.addEventListener("click", () => { hideMenu(); item.action(); });
        menu.append(b);
      }
    }
    menu.hidden = false;
    // Keep the menu inside the canvas.
    const r = viewport.getBoundingClientRect();
    const x = Math.min(clientX - r.left, r.width - menu.offsetWidth - 6);
    const y = Math.min(clientY - r.top, r.height - menu.offsetHeight - 6);
    menu.style.left = Math.max(6, x) + "px";
    menu.style.top = Math.max(6, y) + "px";
    menu.querySelector("button")?.focus();
  }
  function hideMenu() { menu.hidden = true; }
  menu.addEventListener("pointerdown", (e) => e.stopPropagation());
  menu.addEventListener("contextmenu", (e) => e.preventDefault());
  window.addEventListener("blur", hideMenu);

  function canvasMenu(clientX, clientY) {
    const at = screenToWorld(clientX, clientY);
    const add = (type, overrides) => () => addNode(type, at, overrides);
    return [
      { header: "Add block here" },
      { label: "Input: text", action: add("input", { source: "text" }) },
      { label: "Input: web URL", action: add("input", { source: "url", title: "Web page" }) },
      { label: "Input: PDF document", action: add("input", { source: "pdf", title: "PDF" }) },
      { label: "Function", action: add("function") },
      { label: "AI Agent", action: add("agent") },
      { label: "MCP app (Google Docs, …)", action: add("mcp") },
      { label: "Feedback (you judge, it learns)", action: add("feedback") },
      { label: "Memory", action: add("memory") },
      { label: "Output", action: add("output") },
      { label: "Output: PDF file", action: add("output", { saveAs: "pdf", title: "PDF" }) },
      "-",
      { label: "▶ Run flow", action: () => runFlow() },
      { label: "Fit view", action: fitView },
    ];
  }

  function nodeMenu(node) {
    const el = () => nodesEl.querySelector(`.node[data-id="${node.id}"]`);
    const items = [
      { label: "Rename", action: () => { const t = el()?.querySelector(".title"); t?.focus(); t?.select(); } },
      { label: "Duplicate", action: () => duplicateNode(node) },
    ];
    if (node.type !== "memory") {
      items.push({ label: "▶ Run up to here", action: () => runFlow(node.id) });
    }
    if (node.type === "input") {
      items.push("-", { header: "Source" });
      for (const [value, label] of [["text", "Text"], ["url", "Web URL"], ["pdf", "PDF document"]]) {
        items.push({
          label: (sourceOf(node) === value ? "● " : "○ ") + label,
          action: () => { if (sourceOf(node) !== value) { node.data.source = value; changedShape(node); } },
        });
      }
      if (sourceOf(node) === "pdf") {
        items.push({ label: "Choose PDF…", action: () => el()?.querySelector(".pdf-box input[type=file]")?.click() });
      }
    }
    if (node.type === "output") {
      items.push("-", isPdfOut(node)
        ? { label: "Show on canvas instead of PDF", action: () => { node.data.saveAs = "show"; changedShape(node); } }
        : { label: "Save as PDF", action: () => { node.data.saveAs = "pdf"; changedShape(node); } });
      if (isPdfOut(node)) {
        items.push({ label: node.data.template ? "Replace template…" : "Choose template…",
          action: () => el()?.querySelector(".pdf-box input[type=file]")?.click() });
      }
    }
    const last = results.get(node.id)?.value;
    if (last?.__pdf) {
      items.push("-", { label: "Open PDF", action: () => window.open(last.url, "_blank", "noopener") });
    } else if (last !== undefined) {
      items.push("-", { label: "Copy result", action: () => copyText(toText(last)) });
    }
    const wired = state.edges.some((e) => e.from === node.id || e.to === node.id);
    items.push("-");
    if (wired) items.push({ label: "Disconnect all wires", action: () => disconnectNode(node.id) });
    items.push({ label: "Delete", danger: true, action: () => deleteNode(node.id) });
    return items;
  }

  function edgeMenu(edge) {
    const from = findNode(edge.from)?.data.title || "?";
    const to = findNode(edge.to)?.data.title || "?";
    return [
      { header: `${from} → ${to}` },
      { label: "Delete wire", danger: true, action: () => deleteEdge(edge.id) },
    ];
  }

  viewport.addEventListener("contextmenu", (e) => {
    // Inside text boxes, keep the browser's own menu (copy, paste, spelling).
    if (e.target.closest("textarea, input, select")) return;
    e.preventDefault();
    const edgeId = e.target.dataset?.edge;
    const nodeEl = e.target.closest(".node");
    if (edgeId) {
      const edge = state.edges.find((x) => x.id === edgeId);
      select("edge", edgeId);
      showMenu(e.clientX, e.clientY, edgeMenu(edge));
    } else if (nodeEl) {
      const node = findNode(nodeEl.dataset.id);
      select("node", node.id);
      showMenu(e.clientX, e.clientY, nodeMenu(node));
    } else {
      showMenu(e.clientX, e.clientY, canvasMenu(e.clientX, e.clientY));
    }
  });
  // Double-clicking empty space opens the same "add" menu.
  viewport.addEventListener("dblclick", (e) => {
    if (e.target.closest(".node, .menu")) return;
    showMenu(e.clientX, e.clientY, canvasMenu(e.clientX, e.clientY));
  });

  function duplicateNode(node) {
    const data = JSON.parse(JSON.stringify(node.data));
    delete data.pdfStatus;
    const copy = { id: uid(), type: node.type, x: node.x + 30, y: node.y + 30, data };
    // "AI Agent 2" duplicates to "AI Agent 3", not "AI Agent 2 2".
    copy.data.title = uniqueName((node.data.title || TYPES[node.type].label).replace(/ \d+$/, ""));
    state.nodes.push(copy);
    renderNode(copy);
    select("node", copy.id);
    renderWires();
    save();
  }
  function disconnectNode(id) {
    state.edges = state.edges.filter((e) => e.from !== id && e.to !== id);
    renderWires();
    save();
  }
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); flash("Copied."); }
    catch { flash("Couldn't copy: your browser blocked clipboard access.", true); }
  }

  // ---------- Drop PDF files onto the canvas ----------
  viewport.addEventListener("dragover", (e) => {
    if (![...e.dataTransfer.items].some((i) => i.kind === "file")) return;
    e.preventDefault();
    viewport.classList.add("dropping");
  });
  viewport.addEventListener("dragleave", (e) => {
    if (e.target === viewport) viewport.classList.remove("dropping");
  });
  viewport.addEventListener("drop", (e) => {
    const files = [...e.dataTransfer.files];
    if (!files.length) return;
    e.preventDefault();
    viewport.classList.remove("dropping");
    const pdfs = files.filter((f) => f.type === "application/pdf" || /\.pdf$/i.test(f.name));
    if (!pdfs.length) return flash("Only PDF files can be dropped here.", true);
    // Dropped on a PDF input block: load into that block.
    const target = findNode(e.target.closest?.(".node")?.dataset.id);
    if (target?.type === "input" && sourceOf(target) === "pdf" && pdfs.length === 1) return loadPdf(target, pdfs[0]);
    // Dropped on an Output block: use it as that block's PDF template.
    if (target?.type === "output" && pdfs.length === 1) {
      if (!isPdfOut(target)) { target.data.saveAs = "pdf"; changedShape(target); }
      return loadTemplate(target, pdfs[0]);
    }
    const at = screenToWorld(e.clientX, e.clientY);
    pdfs.forEach((file, i) => {
      const node = addNode("input", { x: at.x + i * 30, y: at.y + i * 30 },
        { source: "pdf", title: file.name.replace(/\.pdf$/i, "") });
      document.activeElement?.blur();
      loadPdf(node, file);
    });
  });

  // Toolbar add buttons put the node in the middle of the view.
  document.querySelectorAll(".toolbar [data-add]").forEach((btn) =>
    btn.addEventListener("click", () => {
      const r = viewport.getBoundingClientRect();
      const c = screenToWorld(r.left + r.width / 2, r.top + r.height / 2);
      const jitter = (state.nodes.length % 5) * 24;
      addNode(btn.dataset.add, { x: c.x - 130 + jitter, y: c.y - 80 + jitter });
    }));

  window.addEventListener("keydown", (e) => {
    const typing = e.target.closest?.("input, textarea, select");
    if (typing) return;
    if ((e.key === "Delete" || e.key === "Backspace") && selected) {
      e.preventDefault();
      selected.kind === "node" ? deleteNode(selected.id) : deleteEdge(selected.id);
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "d" && selected?.kind === "node") {
      e.preventDefault();
      duplicateNode(findNode(selected.id));
    } else if (e.key === "Escape") {
      hideMenu();
      select(null);
    }
  });

  // ---------- Running the flow ----------
  function topoOrder() {
    const indeg = new Map(state.nodes.map((n) => [n.id, 0]));
    state.edges.forEach((e) => indeg.set(e.to, indeg.get(e.to) + 1));
    const queue = state.nodes.filter((n) => indeg.get(n.id) === 0).map((n) => n.id);
    const order = [];
    while (queue.length) {
      const id = queue.shift();
      order.push(id);
      state.edges.filter((e) => e.from === id).forEach((e) => {
        indeg.set(e.to, indeg.get(e.to) - 1);
        if (indeg.get(e.to) === 0) queue.push(e.to);
      });
    }
    return order;
  }

  // Every block `id` depends on (including itself, and global memories if an agent is involved).
  function upstreamOf(id) {
    const seen = new Set();
    const stack = [id];
    while (stack.length) {
      const cur = stack.pop();
      if (seen.has(cur)) continue;
      seen.add(cur);
      state.edges.filter((e) => e.to === cur).forEach((e) => stack.push(e.from));
    }
    if ([...seen].some((n) => ["agent", "mcp"].includes(findNode(n)?.type))) {
      state.nodes.filter((n) => n.type === "memory" && n.data.global).forEach((n) => seen.add(n.id));
    }
    return seen;
  }

  // Runs the whole flow, or with `targetId` only that block and what feeds it.
  async function runFlow(targetId) {
    if (running) return;
    if (!state.nodes.length) return flash("Add some nodes first.", true);
    running = true;
    const runBtn = document.getElementById("run");
    runBtn.disabled = true;
    const scope = targetId ? upstreamOf(targetId) : new Set(state.nodes.map((n) => n.id));
    scope.forEach((id) => { results.delete(id); mcpRunInfo.delete(id); updateNodeResult(id); });

    const order = targetId ? [targetId] : topoOrder();
    const done = new Map(); // id -> Promise<value>
    let failures = 0;

    // Each node starts as soon as all its upstream nodes finish, so
    // independent branches (e.g. two agents) run in parallel.
    const runNode = (id) => {
      if (done.has(id)) return done.get(id);
      const p = (async () => {
        const node = findNode(id);
        let incoming = state.edges.filter((e) => e.to === id);
        // For AI agents, Memory blocks are background rules, not input.
        let memory = [];
        if (node.type === "agent" || node.type === "mcp") {
          const isMem = (e) => findNode(e.from)?.type === "memory";
          const wired = incoming.filter(isMem).map((e) => e.from);
          incoming = incoming.filter((e) => !isMem(e));
          const global = state.nodes.filter((n) => n.type === "memory" && n.data.global).map((n) => n.id);
          memory = await Promise.all([...new Set([...global, ...wired])].map(runNode));
          memory = memory.map(toText).filter((t) => t.trim());
          memory.push(...lessonsFor(id)); // what Feedback blocks have learned
        }
        const inputs = await Promise.all(incoming.map((e) => runNode(e.from)));
        const byName = {};
        incoming.forEach((e, i) => { byName[(findNode(e.from).data.title || "").trim()] = inputs[i]; });
        results.set(id, { running: true });
        updateNodeResult(id);
        renderWires();
        try {
          const value = await TYPES[node.type].run(node, inputs, memory, byName);
          results.set(id, { value });
          return value;
        } catch (err) {
          failures++;
          results.set(id, { error: err?.message || String(err) });
          throw new Error("upstream failed");
        } finally {
          updateNodeResult(id);
          renderWires();
        }
      })();
      done.set(id, p);
      return p;
    };

    flash("Running…");
    await Promise.allSettled(order.map(runNode));
    // Nodes skipped because something upstream failed.
    state.nodes.filter((n) => scope.has(n.id)).forEach((n) => {
      if (!results.has(n.id)) {
        results.set(n.id, { error: "Skipped: an upstream node failed." });
        updateNodeResult(n.id);
      } else if (results.get(n.id).running) {
        results.set(n.id, { error: "Skipped: an upstream node failed." });
        updateNodeResult(n.id);
      }
    });
    running = false;
    runBtn.disabled = false;
    renderWires();
    flash(failures ? `Finished with ${failures} error(s).` : targetId ? "Done." : "Flow finished.", !!failures);
  }

  let flashTimer;
  function flash(msg, isError = false) {
    statusEl.textContent = msg;
    statusEl.classList.toggle("error", isError);
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { statusEl.textContent = ""; }, 4000);
  }

  // ---------- Toolbar actions ----------
  document.getElementById("run").addEventListener("click", () => runFlow());

  document.getElementById("fit").addEventListener("click", fitView);
  function fitView() {
    if (!state.nodes.length) return;
    const els = [...nodesEl.children];
    const minX = Math.min(...state.nodes.map((n) => n.x));
    const minY = Math.min(...state.nodes.map((n) => n.y));
    const maxX = Math.max(...els.map((el) => el.offsetLeft + el.offsetWidth));
    const maxY = Math.max(...els.map((el) => el.offsetTop + el.offsetHeight));
    const r = viewport.getBoundingClientRect();
    const pad = 60;
    view.k = Math.min(1.2, Math.max(0.25, Math.min((r.width - pad * 2) / (maxX - minX), (r.height - pad * 2) / (maxY - minY))));
    view.x = (r.width - (maxX - minX) * view.k) / 2 - minX * view.k;
    view.y = (r.height - (maxY - minY) * view.k) / 2 - minY * view.k;
    applyView();
    save();
  }

  document.getElementById("export").addEventListener("click", () => {
    const blob = new Blob([JSON.stringify(state, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "flow.json";
    a.click();
    URL.revokeObjectURL(a.href);
  });
  const fileInput = document.getElementById("file");
  document.getElementById("import").addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", async () => {
    const f = fileInput.files[0];
    if (!f) return;
    try {
      load(JSON.parse(await f.text()));
      requestAnimationFrame(fitView);
    } catch {
      flash("That file isn't a valid flow.", true);
    }
    fileInput.value = "";
  });
  document.getElementById("clear").addEventListener("click", () => {
    if (state.nodes.length && !confirm("Remove every node from the canvas?")) return;
    load({ nodes: [], edges: [] });
  });
  document.getElementById("example").addEventListener("click", () => {
    if (state.nodes.length && !confirm("Replace the canvas with the example flow?")) return;
    load(exampleFlow());
    requestAnimationFrame(fitView);
  });

  function exampleFlow() {
    return {
      nodes: [
        { id: "in1", type: "input", x: 0, y: 60, data: { title: "Customer review",
          text: "The delivery was two days late and the box was crushed, but the headphones themselves sound amazing and support replied within an hour." } },
        { id: "fn1", type: "function", x: 320, y: 0, data: { title: "Clean text",
          code: "return input.trim().replace(/\\s+/g, ' ');" } },
        { id: "ag1", type: "agent", x: 640, y: -230, data: { title: "Sentiment agent",
          instructions: "Classify the sentiment of the review as positive, negative, or mixed. Reply with one word.", effort: "low" } },
        { id: "ag2", type: "agent", x: 640, y: 200, data: { title: "Reply writer",
          instructions: "Write a short, warm reply from the store to this customer review (2-3 sentences).", effort: "medium" } },
        { id: "fn2", type: "function", x: 960, y: 20, data: { title: "Build report",
          code: "const sentiment = byName[\"Sentiment agent\"];\nconst reply = byName[\"Reply writer\"];\nreturn `Sentiment: ${sentiment.trim()}\\n\\nSuggested reply:\\n${reply.trim()}`;" } },
        { id: "out1", type: "output", x: 1280, y: 40, data: { title: "Report" } },
        { id: "mem1", type: "memory", x: 320, y: -300, data: { title: "Store memory",
          text: "We are \"Nova Audio\", an online headphone store. Sign replies as \"The Nova Audio team\".", global: false } },
      ],
      edges: [
        { id: "e1", from: "in1", to: "fn1" },
        { id: "e2", from: "fn1", to: "ag1" },
        { id: "e3", from: "fn1", to: "ag2" },
        { id: "e4", from: "ag1", to: "fn2" },
        { id: "e5", from: "ag2", to: "fn2" },
        { id: "e6", from: "fn2", to: "out1" },
        { id: "e7", from: "mem1", to: "ag2" },
      ],
    };
  }

  // ---------- Boot ----------
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null"); } catch {}
  if (saved && saved.nodes?.length) {
    load(saved);
  } else {
    load(exampleFlow());
    requestAnimationFrame(fitView);
  }
  window.addEventListener("resize", renderWires);
})();
