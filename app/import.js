// Reads a partly-filled Word draft (.docx) and pulls out the text written under each report section,
// so it can be loaded into the app as notes. Pure parsing: no database or page access in here.
//
// Works on both of these:
//  - a draft exported from this app (red = SM&E boilerplate, black = assessor notes), and
//  - a draft someone built by hand in Word (headings may be auto-numbered, boilerplate may be any colour or missing).
// Anything that matches the app's own boilerplate is dropped (the app prints it again on export); everything else
// is kept as the author's text.
import { SECTIONS } from "./sections.js";
import * as B from "./boilerplate.js";

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const TITLE_ALIASES = { "6.1": ["Parts/Service & Showroom/Office Buildings"] };

// ---------- unzip: only word/document.xml is needed ----------
async function readZipEntry(buf, wanted) {
  const u8 = new Uint8Array(buf), dv = new DataView(buf);
  let e = u8.length - 22;
  while (e >= 0 && dv.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error("That is not a Word (.docx) file.");
  const count = dv.getUint16(e + 10, true);
  let p = dv.getUint32(e + 16, true);
  for (let i = 0; i < count && dv.getUint32(p, true) === 0x02014b50; i++) {
    const method = dv.getUint16(p + 10, true), csize = dv.getUint32(p + 20, true);
    const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    const lho = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nlen));
    if (name === wanted) {
      const start = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
      const data = u8.subarray(start, start + csize);
      if (method === 0) return data;
      if (method !== 8) throw new Error("Unsupported compression in the Word file.");
      const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
      return new Uint8Array(await new Response(stream).arrayBuffer());
    }
    p += 46 + nlen + xlen + clen;
  }
  throw new Error("Could not find the document text inside that file.");
}

// ---------- text helpers ----------
const collapse = s => s.replace(/\s+/g, " ").trim();
// Length-preserving, so an index into the normalised text is an index into the original.
const norm = s => s.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/[–—]/g, "-").toLowerCase();
const key = s => norm(s).replace(/&/g, "and").replace(/[^a-z0-9]+/g, " ").trim();
const sentences = s => collapse(s).split(/(?<=[.!?])\s+(?=[A-Z0-9("“])/).filter(Boolean);

const TIER_MARK = /^(?:recommended\s+)?(immediate|short[\s-]?term|long[\s-]?term)(?:\s+needs?)?\s*:?$/i;
const GENERIC_NONE = /^no\b.{0,60}\b(?:immediate|short[\s-]?term|long[\s-]?term)\b.{0,80}\b(?:observed|reported)\b/i;
const tierOf = word => (/^immediate/i.test(word) ? "immediate" : /^long/i.test(word) ? "long" : "short");

// Titles we recognise as section headings, keyed by normalised text.
const TITLE_TO_ID = new Map();
for (const s of SECTIONS) {
  if (s.id === "photo" || s.id === "2.2") continue;
  TITLE_TO_ID.set(key(s.title), s.id);
  (TITLE_ALIASES[s.id] || []).forEach(t => TITLE_TO_ID.set(key(t), s.id));
}
const KNOWN_IDS = new Set(SECTIONS.map(s => s.id).filter(id => id !== "photo" && id !== "2.2"));
const INTRO_SENTENCES = new Set([B.ADA_INTRO, B.WATER_INTRO, B.HAZARD_INTRO].filter(Boolean).flatMap(sentences).map(key));

function headingId(text) {
  const t = collapse(text);
  const m = t.match(/^(\d+(?:\.\d+)*)\.?\s+(.+)$/);
  if (m && KNOWN_IDS.has(m[1])) return m[1];
  return TITLE_TO_ID.get(key(m ? m[2] : t)) || null;
}

// ---------- read paragraphs out of document.xml ----------
const ln = n => n.localName.replace(/^.*:/, ""); // tolerate DOMs that keep the "w:" prefix
const kids = (el, name) => [...el.childNodes].filter(n => n.nodeType === 1 && ln(n) === name);
const attr = (el, name) => (el ? el.getAttributeNS(W, "val") || el.getAttribute("w:val") || "" : "");

function* bodyParagraphs(parent) {
  for (const n of parent.childNodes) {
    if (n.nodeType !== 1) continue;
    if (ln(n) === "p") yield n;
    else if (ln(n) === "sdt") for (const c of kids(n, "sdtContent")) yield* bodyParagraphs(c);
    // tables (cover info, TOC, photo log) are not report-section text
  }
}

function paraInfo(p) {
  const pPr = kids(p, "pPr")[0];
  const style = pPr ? attr(kids(pPr, "pStyle")[0]) : "";
  const outline = pPr ? attr(kids(pPr, "outlineLvl")[0]) : "";
  let text = "";
  const walk = el => {
    for (const n of el.childNodes) {
      if (n.nodeType !== 1) continue;
      if (ln(n) === "t") text += n.textContent;
      else if (ln(n) === "tab") text += " ";
      else if (ln(n) === "br") text += " ";
      else if (ln(n) === "r" || ln(n) === "ins" || ln(n) === "hyperlink" || ln(n) === "smartTag" || ln(n) === "sdt" || ln(n) === "sdtContent" || ln(n) === "fldSimple") walk(n);
      // w:del / w:delText (tracked deletions) are skipped on purpose
    }
  };
  walk(p);
  return { style, outline, text: collapse(text) };
}

const isHeadingStyle = ({ style, outline }) => /^heading\s?[1-4]$/i.test(style) || (outline !== "" && Number(outline) <= 3);

// ---------- main ----------
export async function parseDocx(arrayBuffer, DOMParserImpl = globalThis.DOMParser) {
  const xml = new TextDecoder().decode(await readZipEntry(arrayBuffer, "word/document.xml"));
  const doc = new DOMParserImpl().parseFromString(xml, "application/xml");
  const body = kids(doc.documentElement, "body")[0];
  if (!body) throw new Error("That Word file has no readable text.");

  // 1. Walk the document, filing each paragraph under its section and part (description / condition / recommendations).
  const found = new Map(); // id -> { desc: [], cond: [], rec: [] }
  const skippedHeadings = [];
  let id = null, part = "desc";
  for (const p of bodyParagraphs(body)) {
    const info = paraInfo(p);
    const { text } = info;
    if (!text || /^toc/i.test(info.style)) continue;
    const k = key(text);

    if (/^section \d+(\.\d+)?$/i.test(text)) { id = null; continue; }           // "SECTION 4.0" banner line
    const hid = text.length < 120 ? headingId(text) : null;
    if (hid) { id = hid; part = "desc"; if (!found.has(id)) found.set(id, { desc: [], cond: [], rec: [] }); continue; }
    if (isHeadingStyle(info)) { if (id) skippedHeadings.push(text); id = null; continue; } // a heading we don't track ends the section
    if (/^appendix [a-z]\b/i.test(text)) { id = null; continue; }
    if (!id) continue;
    if (/^\d{1,3}$/.test(text)) continue;                                   // stray page number
    if (k.startsWith("survey condition and analysis")) { part = "cond"; continue; }
    if (k === "recommendations") { part = "rec"; continue; }
    if (/^\[[^\]]*\]$/.test(text)) continue;                                  // grey "[to complete]" placeholder
    const rest = sentences(text).filter(x => !INTRO_SENTENCES.has(key(x)));  // the app prints its own section intros
    if (rest.length) found.get(id)[part].push(rest.join(" "));
  }

  // 2. Strip what the app already prints as boilerplate; whatever is left is the author's own text.
  const sections = {};
  const suppress = {};
  let total = 0;
  for (const [sid, parts] of found) {
    const bp = B.SECTION_DEFAULTS[sid] || {};
    const out = { desc: [], cond: [], rec: [] };

    for (const part of ["desc", "cond"]) {
      const raw = (bp[part] || "").replace(/…$/, "").trim();
      const bpSents = sentences(raw);
      const bpKeys = new Set(bpSents.map(key));
      // A lowercase-starting default sentence is a predicate; the author's text is its subject ("Asphalt pavement" + "were observed in...").
      const tails = bpSents.filter(x => /^[a-z]/.test(x)).map(x => norm(x));
      let matched = false;
      for (const para of parts[part]) {
        const kept = [];
        for (let s of sentences(para)) {
          if (bpKeys.has(key(s))) { matched = true; continue; }
          const ns = norm(s);
          const tail = tails.find(t => ns.endsWith(t));
          if (tail) { matched = true; s = s.slice(0, s.length - tail.length).trim(); if (!s) continue; }
          kept.push(s);
        }
        if (kept.length) out[part].push(kept.join(" "));
      }
      // Wrote their own wording instead of ours -> don't print the red default on top of it.
      if (out[part].length && raw && !matched) suppress[`${sid}:${part}`] = true;
    }

    const bpRecKeys = new Set((bp.rec || "").split("\n").map(key).filter(Boolean));
    let tier = "short", recMatched = false;
    const recByTier = { immediate: [], short: [], long: [] };
    for (const para of parts.rec) {
      if (bpRecKeys.has(key(para))) { recMatched = true; continue; }
      const kept = [];
      for (const s of sentences(para)) {
        const m = s.match(TIER_MARK);
        if (m) { tier = tierOf(m[1]); continue; }
        if (GENERIC_NONE.test(s)) continue;
        kept.push(s);
      }
      if (kept.length) recByTier[tier].push(kept.join(" "));
    }
    for (const t of ["immediate", "short", "long"]) {
      if (recByTier[t].length) out.rec.push({ tier: t, text: recByTier[t].join("\n") });
    }
    const hasRealBpRec = bp.rec && !bp.rec.startsWith("No recommended Immediate Needs");
    if (out.rec.length && hasRealBpRec && !recMatched) suppress[`${sid}:rec`] = true;

    const n = out.desc.length + out.cond.length + out.rec.length;
    if (n) { sections[sid] = out; total += n; }
  }
  return { sections, suppress, total, skippedHeadings };
}
