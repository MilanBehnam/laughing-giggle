// Builds output PDFs, optionally on top of a template PDF so its design is kept.
//
// Two ways a template is used:
//  - Form template (the PDF has fillable fields): the fields are filled by name and
//    every page stays exactly as designed.
//  - Background template (no fields, e.g. a letterhead): each template page is drawn
//    as the background and the text is laid out inside the margins, flowing onto
//    more pages as needed (page 1 of the template first, then its last page for the rest).
import fs from "node:fs/promises";
import path from "node:path";
import { createRequire } from "node:module";
import {
  PDFDocument, PDFName, PDFRef, rgb,
  PDFTextField, PDFCheckBox, PDFDropdown, PDFRadioGroup, PDFOptionList,
} from "pdf-lib";
import fontkit from "@pdf-lib/fontkit";

const require = createRequire(import.meta.url);
const FONT_DIR = path.join(path.dirname(require.resolve("dejavu-fonts-ttf/package.json")), "ttf");
const FONTS = {
  sans: { regular: "DejaVuSans.ttf", bold: "DejaVuSans-Bold.ttf" },
  serif: { regular: "DejaVuSerif.ttf", bold: "DejaVuSerif-Bold.ttf" },
};
const fontCache = new Map();
async function fontBytes(file) {
  if (!fontCache.has(file)) fontCache.set(file, await fs.readFile(path.join(FONT_DIR, file)));
  return fontCache.get(file);
}

const MM = 72 / 25.4;
const A4 = [595.28, 841.89];

async function loadTemplate(bytes) {
  try {
    return await PDFDocument.load(bytes, { ignoreEncryption: true });
  } catch {
    throw new Error("The template couldn't be opened as a PDF.");
  }
}

function fieldType(f) {
  if (f instanceof PDFTextField) return "text";
  if (f instanceof PDFCheckBox) return "checkbox";
  if (f instanceof PDFDropdown) return "dropdown";
  if (f instanceof PDFRadioGroup) return "radio";
  if (f instanceof PDFOptionList) return "list";
  return "other";
}

// What the canvas needs to know about a template.
export async function describeTemplate(bytes) {
  const doc = await loadTemplate(bytes);
  const fields = doc.getForm().getFields().map((f) => {
    const info = { name: f.getName(), type: fieldType(f) };
    if (f instanceof PDFDropdown || f instanceof PDFRadioGroup || f instanceof PDFOptionList) info.options = f.getOptions();
    return info;
  });
  const first = doc.getPage(0);
  return {
    pages: doc.getPageCount(),
    width: Math.round(first.getWidth()),
    height: Math.round(first.getHeight()),
    fields,
  };
}

export async function renderPdf({ templateBytes, content, options = {} }) {
  const template = templateBytes ? await loadTemplate(templateBytes) : null;
  const hasFields = template && template.getForm().getFields().length > 0;
  if (hasFields) return fillForm(template, content, options);
  return layoutText(templateBytes, template, content, options);
}

// ---------- Form templates ----------
async function fillForm(doc, content, options) {
  const values = asObject(content);
  const form = doc.getForm();
  const fields = new Map(form.getFields().map((f) => [f.getName(), f]));
  if (!values) {
    const names = [...fields.keys()].slice(0, 12).join(", ");
    throw new Error(
      `This template has fillable fields (${names}${fields.size > 12 ? ", …" : ""}). ` +
      "Send it a JSON object using those names, e.g. from an AI Agent told to reply in JSON, " +
      "or wire in blocks named after the fields."
    );
  }

  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(await fontBytes(FONTS[options.font === "serif" ? "serif" : "sans"].regular), { subset: true });
  const warnings = [];
  let filled = 0;

  for (const [key, raw] of Object.entries(values)) {
    const field = fields.get(key);
    if (!field) { warnings.push(`No field named "${key}" in the template.`); continue; }
    // Lists become one bullet per line; other data is written out as text.
    const value = raw == null ? ""
      : Array.isArray(raw) ? raw.map((v) => `• ${typeof v === "object" ? JSON.stringify(v) : v}`).join("\n")
      : typeof raw === "object" ? JSON.stringify(raw)
      : String(raw);
    try {
      if (field instanceof PDFTextField) {
        const max = field.getMaxLength();
        const text = max ? value.slice(0, max) : value;
        if (text.includes("\n") && !field.isMultiline()) field.enableMultiline();
        field.setText(text);
        // Use the template's font size when it's a normal size. "Auto" (0) or huge sizes make text
        // grow to fill the box, so fall back to the chosen size. Single-line text shrinks to fit.
        const own = templateFontSize(field);
        const base = own > 0 && own <= 24 ? own : clampNum(Number(options.fontSize) || 11, 6, 24);
        if (field.isMultiline()) {
          field.setFontSize(base);
        } else {
          const rect = field.acroField.getWidgets()[0]?.getRectangle();
          const room = rect ? rect.width - 6 : 200;
          const fitWidth = (base * room) / font.widthOfTextAtSize(text || " ", base);
          const fitHeight = rect ? rect.height * 0.7 : base;
          field.setFontSize(Math.max(5, Math.min(base, fitWidth, fitHeight)));
        }
      } else if (field instanceof PDFCheckBox) {
        /^(true|yes|y|1|x|on|checked)$/i.test(value.trim()) ? field.check() : field.uncheck();
      } else if (field instanceof PDFDropdown || field instanceof PDFOptionList || field instanceof PDFRadioGroup) {
        const match = field.getOptions().find((o) => o.toLowerCase() === value.trim().toLowerCase());
        if (!match) { warnings.push(`"${value}" isn't an option for "${key}" (${field.getOptions().join(", ")}).`); continue; }
        field.select(match);
      } else {
        warnings.push(`Field "${key}" is a type that can't be filled.`); continue;
      }
      filled++;
    } catch (err) {
      warnings.push(`Couldn't fill "${key}": ${err.message}`);
    }
  }
  const missing = [...fields.keys()].filter((n) => !(n in values));
  if (missing.length) warnings.push(`Left empty: ${missing.join(", ")}.`);

  form.updateFieldAppearances(font); // so non-English characters show up in the fields
  let bytes;
  if (options.flatten !== false) {
    form.flatten(); // fields become ordinary page content
    // Flattening removes the fields but pages still list them as annotations; drop those dead links.
    for (const page of doc.getPages()) {
      const annots = page.node.Annots();
      if (!annots) continue;
      const alive = annots.asArray().filter((ref) => !(ref instanceof PDFRef) || doc.context.lookup(ref));
      if (alive.length === annots.size()) continue;
      if (alive.length) page.node.set(PDFName.of("Annots"), doc.context.obj(alive));
      else page.node.delete(PDFName.of("Annots"));
    }
    bytes = await doc.save();
  } else {
    bytes = await doc.save();
  }
  return { bytes, pages: doc.getPageCount(), mode: "form", filled, warnings };
}

function templateFontSize(field) {
  const da = field.acroField.getDefaultAppearance?.() || "";
  const m = da.match(/([\d.]+)\s+Tf/);
  return m ? Number(m[1]) : 0;
}
const clampNum = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function asObject(content) {
  if (content && typeof content === "object" && !Array.isArray(content)) return content;
  if (typeof content === "string") {
    // Accept JSON, also when an AI wrapped it in a ```json code block.
    const m = content.trim().match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
    try {
      const v = JSON.parse(m ? m[1] : content);
      if (v && typeof v === "object" && !Array.isArray(v)) return v;
    } catch {}
  }
  return null;
}

// ---------- Text on a background template (or a plain page) ----------
async function layoutText(templateBytes, template, content, options) {
  const out = await PDFDocument.create();
  out.registerFontkit(fontkit);
  const family = FONTS[options.font === "serif" ? "serif" : "sans"];
  const regular = await out.embedFont(await fontBytes(family.regular), { subset: true });
  const bold = await out.embedFont(await fontBytes(family.bold), { subset: true });

  const bg = template ? await out.embedPdf(templateBytes, template.getPageIndices()) : [];
  const size = clamp(Number(options.fontSize) || 11, 6, 32);
  const lineGap = size * 0.45;
  const color = rgb(0.12, 0.12, 0.14);

  const [mt, mr, mb, ml] = parseMargins(options.margins);
  const firstTop = options.firstTop !== "" && options.firstTop != null && !Number.isNaN(Number(options.firstTop))
    ? Number(options.firstTop) * MM
    : mt;

  let page, y, pageIndex = -1, width, height;
  const newPage = () => {
    pageIndex++;
    const tpl = bg.length ? bg[Math.min(pageIndex, bg.length - 1)] : null;
    [width, height] = tpl ? [tpl.width, tpl.height] : A4;
    page = out.addPage([width, height]);
    if (tpl) page.drawPage(tpl, { x: 0, y: 0, width, height });
    y = height - (pageIndex === 0 ? firstTop : mt);
  };
  newPage();
  if (width - ml - mr < 50 || height - mt - mb < 50) throw new Error("The margins leave too little room for text.");

  const blocks = parseBlocks(toText(content));
  for (const block of blocks) {
    if (block.type === "gap") { y -= size * 0.6; continue; }
    const font = block.bold ? bold : regular;
    const fsize = size * block.scale;
    const indent = block.indent * size * 1.4;
    const maxWidth = width - ml - mr - indent;
    const lines = wrap(block.text, font, fsize, maxWidth - (block.marker ? fsize : 0));
    if (block.spaceBefore) y -= fsize * block.spaceBefore;

    lines.forEach((line, i) => {
      if (y - fsize < mb) newPage();
      const x = ml + indent;
      if (i === 0 && block.marker) page.drawText(block.marker, { x: x - fsize * 0.1, y: y - fsize, size: fsize, font, color });
      page.drawText(line, { x: x + (block.marker ? fsize * 1.1 : 0), y: y - fsize, size: fsize, font, color });
      y -= fsize + lineGap * block.scale;
    });
    if (block.spaceAfter) y -= fsize * block.spaceAfter;
  }

  const bytes = await out.save();
  return { bytes, pages: out.getPageCount(), mode: template ? "background" : "plain", warnings: [] };
}

function parseMargins(text) {
  const nums = String(text ?? "").split(/[\s,;]+/).filter(Boolean).map(Number).filter((n) => Number.isFinite(n) && n >= 0);
  const [t = 25, r = t, b = t, l = r] = nums.length ? nums : [25, 20, 25, 20];
  return [t, r, b, l].map((v) => v * MM);
}

function toText(v) {
  if (v == null) return "";
  if (typeof v === "string") return v;
  try { return JSON.stringify(v, null, 2); } catch { return String(v); }
}

// A little Markdown: headings, bullet and numbered lists, paragraphs. Bold markers are removed.
function parseBlocks(text) {
  const blocks = [];
  let lastWasGap = true;
  for (let raw of text.replace(/\r/g, "").replace(/\t/g, "    ").split("\n")) {
    if (!raw.trim()) {
      if (!lastWasGap) blocks.push({ type: "gap" });
      lastWasGap = true;
      continue;
    }
    lastWasGap = false;
    const indent = Math.min(4, Math.floor(raw.match(/^ */)[0].length / 2));
    let line = raw.trim();
    let block = { type: "text", scale: 1, bold: false, indent: 0 };

    let m;
    if ((m = line.match(/^(#{1,3})\s+(.*)$/))) {
      const level = m[1].length;
      block = { type: "text", scale: [1.6, 1.3, 1.12][level - 1], bold: true, indent: 0, spaceBefore: 0.5, spaceAfter: 0.25 };
      line = m[2];
    } else if ((m = line.match(/^[-*•]\s+(.*)$/))) {
      block = { type: "text", scale: 1, bold: false, indent: indent + 1, marker: "•" };
      line = m[1];
    } else if ((m = line.match(/^(\d+[.)])\s+(.*)$/))) {
      block = { type: "text", scale: 1, bold: false, indent: indent + 1, marker: m[1] };
      line = m[2];
    } else if (/^(-{3,}|\*{3,}|_{3,})$/.test(line)) {
      blocks.push({ type: "gap" });
      continue;
    }
    if (/^\*\*[^*]+\*\*:?$/.test(line)) block.bold = true; // a line that is all bold
    block.text = line.replace(/\*\*(.+?)\*\*/g, "$1").replace(/__(.+?)__/g, "$1").replace(/`([^`]+)`/g, "$1");
    blocks.push(block);
  }
  return blocks;
}

function wrap(text, font, size, maxWidth) {
  const width = (s) => font.widthOfTextAtSize(s, size);
  const lines = [];
  let line = "";
  for (const word of text.split(/ +/)) {
    const candidate = line ? `${line} ${word}` : word;
    if (width(candidate) <= maxWidth) { line = candidate; continue; }
    if (line) lines.push(line);
    // A single word longer than the line: break it.
    let rest = word;
    while (width(rest) > maxWidth && rest.length > 1) {
      let cut = rest.length - 1;
      while (cut > 1 && width(rest.slice(0, cut)) > maxWidth) cut--;
      lines.push(rest.slice(0, cut));
      rest = rest.slice(cut);
    }
    line = rest;
  }
  if (line || !lines.length) lines.push(line);
  return lines;
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
