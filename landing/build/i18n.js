import { readFileSync } from "node:fs";
import { site } from "../site.config.js";

/**
 * Brand and technical terms inserted through `{placeholder}` tokens.
 * Isolated terms are wrapped in `<bdi>` in HTML so Latin names keep their direction inside RTL copy.
 */
const terms = {
  brand: { value: site.name, isolate: true },
  cli: { value: "simt", isolate: true },
  simt: { value: "SIMT", isolate: true },
  publisher: { value: site.publisher, isolate: true },
  year: { value: String(new Date().getFullYear()), isolate: false },
};

const PLACEHOLDER = /\{(\w+)\}/g;

export function loadCatalog(code) {
  return JSON.parse(readFileSync(new URL(`../locales/${code}.json`, import.meta.url), "utf8"));
}

export function lookup(catalog, key) {
  const value = key.split(".").reduce((node, part) => node?.[part], catalog);
  if (value === undefined) {
    throw new Error(`Missing message "${key}"`);
  }
  return value;
}

export function escapeHtml(text) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function termFor(name) {
  const term = terms[name];
  if (!term) {
    throw new Error(`Unknown message placeholder "{${name}}"`);
  }
  return term;
}

/** Plain text with placeholders resolved, for `<title>`, attributes and JSON-LD. */
export function formatText(message) {
  return message.replace(PLACEHOLDER, (_, name) => termFor(name).value);
}

/** Escaped HTML with placeholders resolved and brand terms direction-isolated. */
export function formatHtml(message) {
  let html = "";
  let cursor = 0;
  for (const match of message.matchAll(PLACEHOLDER)) {
    const term = termFor(match[1]);
    html += escapeHtml(message.slice(cursor, match.index));
    html += term.isolate ? `<bdi>${escapeHtml(term.value)}</bdi>` : escapeHtml(term.value);
    cursor = match.index + match[0].length;
  }
  return html + escapeHtml(message.slice(cursor));
}

export const placeholderNames = Object.keys(terms);
