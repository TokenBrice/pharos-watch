import GithubSlugger from "github-slugger";
import { decodeString } from "micromark-util-decode-string";
import { normalizeUri } from "micromark-util-sanitize-uri";

function nextFence(line: string, fence: string): string {
  if (fence) {
    const close = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1];
    return close?.startsWith(fence) ? "" : fence;
  }
  const open = /^ {0,3}(?:(`{3,})[^`]*|(~{3,}).*)$/.exec(line);
  return open?.[1] ?? open?.[2] ?? "";
}

/** Blank fenced lines without shifting source references. A quoted fence
 * ends with its blockquote, and a shorter delimiter cannot close a long one. */
export function markdownProseLines(lines: readonly string[]): string[] {
  let fence = "", quoteDepth = 0;
  return lines.map((raw) => {
    const line = raw.replace(/\r$/, "");
    let text = line, depth = 0;
    while (/^ {0,3}>/.test(text) && (!fence || depth < quoteDepth)) {
      text = text.replace(/^ {0,3}> ?/, "");
      depth++;
    }
    if (depth < quoteDepth) fence = "";
    const next = nextFence(text, fence);
    const prose = fence || next ? "" : line;
    quoteDepth = depth;
    fence = next;
    return prose;
  });
}

function referenceKey(label: string): string {
  return label.trim().replace(/\s+/g, " ").toLowerCase();
}

// Code delimiters must match the entire backtick run. Keep literal contents
// for heading text, but never scan them for links or emphasis.
function inline(source: string, refs: Map<string, string>, links?: string[]): string {
  const tokens = /\\[!-/:-@[-`{-~]|`+|!?\[|\]\(?|<[^<>\n]+>|(?:https?:\/\/|www\.)[^\s<>"\]]+/gi;
  const brackets: { offset: number; start: number; image: boolean; linkIndex: number }[] = [];
  const literals: string[] = [];
  let text = "", cursor = 0;
  for (let match; (match = tokens.exec(source));) {
    const token = match[0];
    text += source.slice(cursor, match.index);
    cursor = tokens.lastIndex;
    if (token.startsWith("`")) {
      const runs = /`+/g;
      runs.lastIndex = cursor;
      let closing;
      while ((closing = runs.exec(source)) && closing[0] !== token) { /* seek matching run */ }
      if (closing) {
        const code = source.slice(cursor, closing.index).replace(/\r?\n/g, " ");
        literals.push(code.startsWith(" ") && code.endsWith(" ") && code.trim() ? code.slice(1, -1) : code);
        text += "\0" + (literals.length - 1) + "\0";
        cursor = tokens.lastIndex = runs.lastIndex;
        continue;
      }
    } else if (token.endsWith("[") && !token.startsWith("\\")) {
      brackets.push({ offset: text.length, start: cursor, image: token === "![", linkIndex: links?.length ?? 0 });
    } else if (token.startsWith("]") && brackets.length) {
      const label = brackets.pop()!;
      let destination = token.endsWith("(") ? readDestination(source, cursor) : undefined;
      if (!destination && refs.size) {
        const suffix = /^\[([^\]\n]*)\]/.exec(source.slice(cursor));
        const key = referenceKey(suffix?.[1] || source.slice(label.start, match.index));
        const href = refs.get(key);
        if (href) destination = { href, end: cursor + (suffix?.[0].length ?? 0) };
      }
      if (destination) {
        links?.splice(label.linkIndex, 0, normalizeUri(decodeString(destination.href)));
        if (label.image) text = text.slice(0, label.offset);
        cursor = tokens.lastIndex = destination.end;
        continue;
      }
    } else if (token.startsWith("<")) {
      if (/^<https?:\/\//i.test(token)) links?.push(normalizeUri(token.slice(1, -1)));
      else if (/^<[^\s@]+@[^\s@]+>$/.test(token)) links?.push("mailto:" + token.slice(1, -1));
      else continue;
    } else if (/^(https?:\/\/|www\.)/i.test(token) && !brackets.length) {
      let url = token.replace(/[?!.,:;*~_]+$/, "");
      while (url.endsWith(")") && url.split(")").length > url.split("(").length) url = url.slice(0, -1);
      links?.push(normalizeUri(/^www\./i.test(url) ? "http://" + url : url));
    }
    text += token;
  }
  return decodeString(text + source.slice(cursor))
    .replace(/(?<![\p{L}\p{N}])(_{1,2})(\S.*?)(?<!\s)\1(?![\p{L}\p{N}])/gu, "$2")
    .replace(/\0(\d+)\0/g, (_, i) => literals[Number(i)]);
}

function readDestination(source: string, index: number) {
  while (/\s/.test(source.charAt(index))) index++;
  const angle = source[index] === "<";
  if (angle) index++;
  const start = index;
  let depth = 0;
  for (; index < source.length; index++) {
    const ch = source[index];
    if (ch === "\\") index++;
    else if (angle) {
      if (ch === ">") break;
    } else if (/\s/.test(ch) || (ch === ")" && !depth)) break;
    else if (ch === "(") depth++;
    else if (ch === ")") depth--;
  }
  const href = source.slice(start, index);
  if (angle && source[index++] !== ">") return;
  const separator = index;
  while (/\s/.test(source.charAt(index))) index++;
  const tail = /(?:"[^"]*"|'[^']*'|\([^)]*\))\s*\)/y;
  if (depth) return;
  if (source[index] === ")") return { href, end: index + 1 };
  if (separator === index) return;
  tail.lastIndex = index;
  if (tail.test(source)) return { href, end: tail.lastIndex };
}

export function collectMarkdownReferences(content: string, prose?: readonly string[]): { anchors: Set<string>; links: string[] } {
  const links: string[] = [];
  const { sections } = scan(content, links, prose);
  return { anchors: new Set(sections.keys()), links };
}

/** Zero-based, end-exclusive source lines and UTF-16 character offsets. */
export interface MarkdownSectionRange {
  startLine: number;
  endLine: number;
  start: number;
  end: number;
}

export interface MarkdownSections {
  content: string;
  lines: string[];
  whole: MarkdownSectionRange;
  sections: ReadonlyMap<string, MarkdownSectionRange>;
}

/** Resolve source ranges using the renderer's slugs, including duplicate IDs. */
export function parseMarkdownSections(content: string): MarkdownSections {
  return scan(content);
}

function scan(content: string, links?: string[], prose?: readonly string[]): MarkdownSections {
  const lines = content.split("\n");
  prose ??= markdownProseLines(lines);
  // Definitions may follow their uses. Only documents containing a possible
  // definition need this preliminary pass.
  const definitions = new Set<number>();
  const refs = new Map<string, string>();
  if (content.includes("]:")) {
    for (const [index, line] of prose.entries()) {
      const match = /^ {0,3}\[([^\]]+)\]:\s*(?:<([^>]+)>|(\S+))/.exec(line);
      if (!match) continue;
      const key = referenceKey(match[1]);
      if (!refs.has(key)) refs.set(key, match[2] ?? match[3]);
      definitions.add(index);
    }
  }
  const whole = { startLine: 0, endLine: lines.length, start: 0, end: content.length };
  const sections = new Map<string, MarkdownSectionRange>();
  const pending: Array<{ level: number; range: MarkdownSectionRange }> = [];
  const slugger = new GithubSlugger();
  let offset = 0, paragraph = -1;
  function flush(end: number, level?: number) {
    if (paragraph < 0) return;
    if (links || level) {
      const raw = content.slice(paragraph, end).trim();
      if (level) heading(level, raw.replace(/^\s+/gm, ""), paragraphLine, paragraph);
      else inline(raw, refs, links);
    }
    paragraph = -1;
  }
  function heading(level: number, source: string, startLine: number, start: number) {
    while (pending.length && pending[pending.length - 1].level >= level) {
      const previous = pending.pop()!;
      previous.range.endLine = startLine;
      previous.range.end = start;
    }
    const range = { ...whole, startLine, start };
    sections.set(slugger.slug(inline(source, refs, links)), range);
    pending.push({ level, range });
  }
  let line = 0, paragraphLine = 0;
  for (const raw of lines) {
    const start = offset, startLine = line++;
    offset += raw.length + 1;
    const value = prose[startLine];
    if (definitions.has(startLine)) {
      flush(start);
      continue;
    }
    const atx = /^ {0,3}(#{1,6})(?=[ \t]|$)(.*)$/.exec(value);
    if (atx || !value.trim()) {
      flush(start);
      if (atx) heading(atx[1].length, atx[2].replace(/[ \t]+#+[ \t]*$/, "").trim(), startLine, start);
    } else if (/^ {0,3}(=+|-+)[ \t]*$/.test(value)) {
      flush(start, value.includes("=") ? 1 : 2);
    } else if (paragraph < 0) {
      paragraph = start;
      paragraphLine = startLine;
    }
  }
  flush(content.length);
  return { content, lines, whole, sections };
}

export function resolveMarkdownSectionRange(document: MarkdownSections, anchor?: string): MarkdownSectionRange {
  if (anchor === undefined) return document.whole;
  const range = document.sections.get(anchor);
  if (!range) throw new Error(`Missing Markdown anchor: #${anchor}`);
  return range;
}

/** Union intersecting or adjacent source ranges; whole-file selection subsumes sections. */
export function mergeMarkdownSectionRanges(ranges: readonly MarkdownSectionRange[]): MarkdownSectionRange[] {
  const merged: MarkdownSectionRange[] = [];
  for (const range of [...ranges].sort((a, b) => a.start - b.start || a.end - b.end)) {
    const previous = merged.at(-1);
    if (previous && range.start <= previous.end) {
      previous.end = Math.max(previous.end, range.end);
      previous.endLine = Math.max(previous.endLine, range.endLine);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

export function requiresDocNavigation(content: string): boolean {
  const lines = content.split("\n");
  return lines.length - (lines.at(-1) === "" ? 1 : 0) >= 400 || Buffer.byteLength(content, "utf8") >= 50 * 1024;
}
