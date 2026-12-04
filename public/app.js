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
  const TYPES = {
    input: {
      label: "Input",
      hasIn: false,
      hasOut: true,
      defaults: () => ({ title: "Input", text: "" }),
      fields: [{ key: "text", label: "Value", kind: "textarea", rows: 4 }],
      run: async (node) => node.data.text,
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
      }),
      fields: [
        { key: "instructions", label: "Instructions", kind: "textarea", rows: 4 },
        { key: "effort", label: "Effort", kind: "select", options: ["low", "medium", "high"] },
      ],
      help: "Incoming values are joined and sent to Claude with these instructions. Wired Memory blocks are added as background rules.",
      run: async (node, inputs, memory = []) => {
        const input = inputs.map(toText).join("\n\n");
        const res = await fetch("/api/agent", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ instructions: node.data.instructions, effort: node.data.effort, input, memory }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
        return body.output;
      },
    },
    web: {
      label: "Web URL",
      hasIn: true,
      hasOut: true,
      defaults: () => ({ title: "Web URL", url: "https://example.com", method: "GET", format: "readable text" }),
      fields: [
        { key: "url", label: "URL", kind: "text", placeholder: "https://…" },
        { key: "method", label: "Method", kind: "select", options: ["GET", "POST"] },
        { key: "format", label: "Result", kind: "select", options: ["readable text", "raw"] },
      ],
      help: "Fetches the URL when the flow runs. Put {{input}} in the URL to insert an incoming value. With POST, the incoming value is sent as the body. JSON responses come back as data.",
      run: async (node, inputs) => {
        const incoming = inputs.length ? toText(inputs[0]) : "";
        let url = (node.data.url || "").trim();
        if (!url && incoming) url = incoming.trim();
        url = url.replace(/\{\{\s*input\s*\}\}/g, encodeURIComponent(incoming));
        if (!url) throw new Error("Enter a URL.");
        const res = await fetch("/api/fetch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            url,
            method: node.data.method,
            body: node.data.method === "POST" ? incoming : undefined,
            format: node.data.format === "raw" ? "raw" : "text",
          }),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(body.error || `Request failed (${res.status})`);
        return body.output;
      },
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
      defaults: () => ({ title: "Output" }),
      fields: [],
      run: async (node, inputs) => (inputs.length <= 1 ? inputs[0] : inputs),
    },
  };

  // ---------- State ----------
  let state = { nodes: [], edges: [] };
  const view = { x: 40, y: 40, k: 1 };
  let selected = null; // { kind: "node" | "edge", id }
  const results = new Map(); // nodeId -> { value?, error? }
  let running = false;

  const uid = () => Math.random().toString(36).slice(2, 10);
  const findNode = (id) => state.nodes.find((n) => n.id === id);

  function toText(v) {
    if (v === undefined) return "";
    if (typeof v === "string") return v;
    try { return JSON.stringify(v, null, 2); } catch { return String(v); }
  }

  // ---------- Persistence ----------
  let saveTimer;
  function saveNow() {
    clearTimeout(saveTimer);
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...state, view })); } catch {}
  }
  function save() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveNow, 200);
  }
  // Don't lose the last few edits if the tab is closed or reloaded right away.
  window.addEventListener("pagehide", saveNow);
  function load(data) {
    state = {
      nodes: (data.nodes || []).filter((n) => TYPES[n.type]),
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
    kind.textContent = type.label;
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
      const label = document.createElement("label");
      label.textContent = f.label;
      let input;
      if (f.kind === "checkbox") {
        const row = document.createElement("label");
        row.className = "check";
        const box = document.createElement("input");
        box.type = "checkbox";
        box.checked = !!node.data[f.key];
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
        for (const o of f.options) input.add(new Option(o, o));
        input.addEventListener("change", () => { node.data[f.key] = input.value; save(); });
      } else {
        input = document.createElement("textarea");
        input.rows = f.rows || 3;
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
      body.append(label, input);
    }
    if (type.help) {
      const help = document.createElement("div");
      help.className = "help";
      help.textContent = type.help;
      body.append(help);
    }
    if (node.type !== "input" && node.type !== "memory") {
      const res = document.createElement("div");
      res.className = "result";
      body.append(res);
    }
    el.append(body);

    if (type.hasIn) {
      const p = document.createElement("div");
      p.className = "port in";
      p.title = "Input";
      el.append(p);
    }
    if (type.hasOut) {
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
    if (!r || r.running) {
      res.textContent = r?.running ? "Running…" : "No result yet. Press ▶ Run flow.";
    } else if (r.error) {
      res.textContent = r.error;
      res.classList.add("error");
    } else {
      res.textContent = toText(r.value) || "(empty)";
      res.classList.add("filled");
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
  function addNode(type, pos) {
    const node = { id: uid(), type, x: Math.round(pos.x), y: Math.round(pos.y), data: TYPES[type].defaults() };
    node.data.title = uniqueName(TYPES[type].label);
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
    state.nodes = state.nodes.filter((n) => n.id !== id);
    state.edges = state.edges.filter((e) => e.from !== id && e.to !== id);
    results.delete(id);
    nodesEl.querySelector(`.node[data-id="${id}"]`)?.remove();
    selected = null;
    renderWires();
    save();
  }
  function deleteEdge(id) {
    state.edges = state.edges.filter((e) => e.id !== id);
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
  viewport.addEventListener("wheel", (e) => {
    if (e.target.closest("textarea, .result") && !e.ctrlKey) return; // let text areas scroll
    e.preventDefault();
    const before = screenToWorld(e.clientX, e.clientY);
    view.k = Math.min(2, Math.max(0.25, view.k * Math.exp(-e.deltaY * 0.0015)));
    const r = viewport.getBoundingClientRect();
    view.x = e.clientX - r.left - before.x * view.k;
    view.y = e.clientY - r.top - before.y * view.k;
    applyView();
    save();
  }, { passive: false });

  // Double-click empty space to open the add menu.
  let menuPos = null;
  viewport.addEventListener("dblclick", (e) => {
    if (e.target.closest(".node")) return;
    const r = viewport.getBoundingClientRect();
    menuPos = screenToWorld(e.clientX, e.clientY);
    menu.style.left = e.clientX - r.left + "px";
    menu.style.top = e.clientY - r.top + "px";
    menu.hidden = false;
  });
  function hideMenu() { menu.hidden = true; }
  menu.addEventListener("pointerdown", (e) => e.stopPropagation());
  menu.addEventListener("click", (e) => {
    const type = e.target.dataset.add;
    if (type && menuPos) addNode(type, menuPos);
    hideMenu();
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

  async function runFlow() {
    if (running) return;
    if (!state.nodes.length) return flash("Add some nodes first.", true);
    running = true;
    const runBtn = document.getElementById("run");
    runBtn.disabled = true;
    results.clear();
    state.nodes.forEach((n) => updateNodeResult(n.id));

    const order = topoOrder();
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
        if (node.type === "agent") {
          const isMem = (e) => findNode(e.from)?.type === "memory";
          const wired = incoming.filter(isMem).map((e) => e.from);
          incoming = incoming.filter((e) => !isMem(e));
          const global = state.nodes.filter((n) => n.type === "memory" && n.data.global).map((n) => n.id);
          memory = await Promise.all([...new Set([...global, ...wired])].map(runNode));
          memory = memory.map(toText).filter((t) => t.trim());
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
    state.nodes.forEach((n) => {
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
    flash(failures ? `Finished with ${failures} error(s).` : "Flow finished.", !!failures);
  }

  let flashTimer;
  function flash(msg, isError = false) {
    statusEl.textContent = msg;
    statusEl.classList.toggle("error", isError);
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => { statusEl.textContent = ""; }, 4000);
  }

  // ---------- Toolbar actions ----------
  document.getElementById("run").addEventListener("click", runFlow);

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
