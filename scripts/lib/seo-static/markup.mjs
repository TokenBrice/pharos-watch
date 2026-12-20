import { decodeHtml, parseAttributes } from "../seo-html-parse.mjs";

export function getAnchorHrefs(html) {
  const hrefs = [];
  const anchorPattern = /<a\b[^>]*>/gi;
  let match = anchorPattern.exec(html);
  while (match) {
    const attrs = parseAttributes(match[0]);
    const href = attrs.get("href");
    if (href) hrefs.push(href);
    match = anchorPattern.exec(html);
  }
  return hrefs;
}

/** Only real exported markup: RSC flight data and JSON-LD live in `<script>`. */
export function stripEmbeddedScripts(html) {
  // Repeat until stable so removing one block cannot leave a reassembled one.
  let previous;
  do {
    previous = html;
    html = html.replace(/<script\b[^>]*>[\s\S]*?<\/script\b[^>]*>/gi, "");
  } while (html !== previous);
  return html;
}

/** Text of the exported markup including hidden panels, ignoring tags and hydration comments. */
export function extractMarkupText(html) {
  return decodeHtml(
    html
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<[^>]+>/g, " "),
  ).replace(/\s+/g, " ").trim();
}

export const VOID_ELEMENT_NAMES = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "param",
  "source",
  "track",
  "wbr",
]);

/**
 * Exported markup with non-element content removed: `<head>`, hydration
 * comments, and `<script>`/`<style>`/`<template>` bodies. RSC flight payloads
 * and JSON-LD live inside `<script>`, so text there is never HTML evidence.
 */
export function stripNonElementMarkup(html) {
  return html
    .replace(/<head\b[\s\S]*?<\/head>/i, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|template)\b[\s\S]*?<\/\1>/gi, " ");
}

/** Real markup tags in source order, with parsed attributes on opening tags. */
export function collectElementTags(html) {
  const tags = [];
  const tagStart = /<(\/?)([A-Za-z][\w:-]*)/g;
  for (let match; (match = tagStart.exec(html));) {
    const [, closingMark, rawName] = match;
    // A quoted attribute may contain ">" or markup that looks like another tag.
    let end = tagStart.lastIndex;
    while (end < html.length && html[end] !== ">") {
      const char = html[end];
      if (char === '"' || char === "'") {
        end = html.indexOf(char, end + 1);
        if (end === -1) break;
      }
      end++;
    }
    if (end === -1 || end === html.length) continue;
    tagStart.lastIndex = end + 1;
    const raw = html.slice(match.index, end + 1);
    tags.push({
      name: rawName.toLowerCase(),
      closing: closingMark === "/",
      selfClosing: /\/\s*>$/.test(raw),
      start: match.index,
      end: match.index + raw.length,
      attrs: closingMark === "/" ? new Map() : parseAttributes(raw),
    });
  }
  return tags;
}

export function openingElementTags(tags, predicate) {
  const matches = [];
  tags.forEach((tag, index) => {
    if (!tag.closing && predicate(tag)) matches.push({ tag, index });
  });
  return matches;
}

/** Outer HTML of the element opened at `index`, bounded by its matching close tag. */
export function elementOuterHtml(html, tags, index) {
  const open = tags[index];
  if (open.selfClosing || VOID_ELEMENT_NAMES.has(open.name)) return html.slice(open.start, open.end);
  let depth = 0;
  for (let cursor = index; cursor < tags.length; cursor += 1) {
    const tag = tags[cursor];
    if (tag.name !== open.name) continue;
    if (tag.closing) {
      depth -= 1;
      if (depth === 0) return html.slice(open.start, tag.end);
    } else if (!tag.selfClosing && !VOID_ELEMENT_NAMES.has(tag.name)) {
      depth += 1;
    }
  }
  return html.slice(open.start);
}

export function formatIdList(values, max = 6) {
  return `${values.slice(0, max).join(", ")}${values.length > max ? ` (+${values.length - max} more)` : ""}`;
}
