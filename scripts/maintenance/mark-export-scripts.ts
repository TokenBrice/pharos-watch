#!/usr/bin/env node

import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import { isMainThread, Worker } from "node:worker_threads";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import {
  CSP_INVENTORY_FILE,
  NON_EXECUTABLE_SCRIPT_TYPES,
  normalizeScriptType,
  parseReleaseSaltManifest,
} from "@shared/lib/site-csp";
import { parseCliInteger, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";

const INLINE_SCRIPT_PREFIX = "/_next/static/inline/";
const INLINE_SCRIPT_DIR = "_next/static/inline";
const CLASSIC_JS_MIME_TYPES = new Set([
  "application/ecmascript",
  "application/javascript",
  "application/x-ecmascript",
  "application/x-javascript",
  "text/ecmascript",
  "text/javascript",
  "text/javascript1.0",
  "text/javascript1.1",
  "text/javascript1.2",
  "text/javascript1.3",
  "text/javascript1.4",
  "text/javascript1.5",
  "text/jscript",
  "text/livescript",
  "text/x-ecmascript",
  "text/x-javascript",
]);
// React Fizz streaming markers ($RT/$RB/$RV/$RC/$RS/$RX/$RM/$RR) and Next RSC
// flight payloads appended as direct <body> children after the hydrated tree.
const BODY_TAIL_SCRIPT_PATTERN =
  /^\s*(?:requestAnimationFrame\(function\(\)\{\$RT=|\$R[A-Z]\b|\(self\.__next_f\s*=|self\.__next_f\.push\()/;

function sha256Hex(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

function parseStrictHtml(html: string): DefaultTreeAdapterTypes.Document {
  return parse(html, {
    sourceCodeLocationInfo: true,
    scriptingEnabled: true,
    onParseError(error) {
      // These input characters cannot change the script tag boundaries.
      if (
        error.code === "missing-doctype"
        || error.code === "control-character-in-input-stream"
        || error.code === "noncharacter-in-input-stream"
      ) return;
      throw new Error(`${error.code} at ${error.startOffset}`);
    },
  });
}

interface ExecutableInlineScript {
  start: number;
  end: number;
  code: string;
  bodyTail: boolean;
  attrs: readonly { name: string; value: string }[];
}

function collectExecutableInlineScripts(html: string): {
  scripts: ExecutableInlineScript[];
  bodyEndOffset: number | null;
  headInsertOffset: number | null;
} {
  const document = parseStrictHtml(html);
  const scripts: ExecutableInlineScript[] = [];
  let bodyEndOffset: number | null = null;
  // Right after `<meta charset>`, which must stay within the first 1024 bytes.
  let headInsertOffset: number | null = null;

  function visit(parent: DefaultTreeAdapterTypes.ParentNode) {
    const parentIsBody = "tagName" in parent && parent.tagName === "body";
    if (parentIsBody && parent.sourceCodeLocation?.endTag) {
      bodyEndOffset = parent.sourceCodeLocation.endTag.startOffset;
    }
    for (const node of parent.childNodes) {
      if (!("tagName" in node)) continue;
      if (node.attrs.some(({ name }) => name === "nonce")) {
        throw new Error("Unexpected nonce attribute");
      }
      // Template contents live in a detached fragment. Never rewrite them.
      if (node.tagName === "template") continue;
      if (node.tagName !== "script") {
        if (node.tagName === "meta" && node.attrs.some(({ name }) => name === "charset")) {
          headInsertOffset ??= node.sourceCodeLocation?.endOffset ?? null;
        }
        visit(node);
        continue;
      }
      const location = node.sourceCodeLocation;
      if (!location?.startTag || !location.endTag || node.namespaceURI !== "http://www.w3.org/1999/xhtml") {
        throw new Error("Ambiguous script element");
      }
      if (node.attrs.some(({ name }) => name === "src")) continue;
      const typeAttr = node.attrs.find(({ name }) => name === "type");
      const normalizedType = normalizeScriptType(typeAttr?.value);
      if (NON_EXECUTABLE_SCRIPT_TYPES.has(normalizedType)) continue;
      if (normalizedType !== "" && !CLASSIC_JS_MIME_TYPES.has(normalizedType)) {
        throw new Error(`Unsupported inline script type: ${normalizedType}`);
      }
      const code = html.slice(location.startTag.endOffset, location.endTag.startOffset);
      const bodyTail = parentIsBody && node.attrs.length === 0 && BODY_TAIL_SCRIPT_PATTERN.test(code);
      scripts.push({
        start: location.startTag.startOffset,
        end: location.endTag.endOffset,
        code,
        bodyTail,
        attrs: node.attrs,
      });
    }
  }
  visit(document);
  return { scripts, bodyEndOffset, headInsertOffset };
}

function assertNoExecutableInlineScripts(html: string): void {
  const { scripts } = collectExecutableInlineScripts(html);
  if (scripts.length > 0) {
    throw new Error(`Found ${scripts.length} unexternalized executable inline script(s)`);
  }
}

export function externalizeHtmlInlineScripts(
  html: string,
  assets: Map<string, string>,
): { html: string; externalizedCount: number } {
  const { scripts, bodyEndOffset, headInsertOffset } = collectExecutableInlineScripts(html);
  if (scripts.length === 0) return { html, externalizedCount: 0 };

  const registerAsset = (code: string): string => {
    const hash = sha256Hex(code).slice(0, 20);
    const filename = `${hash}.js`;
    if (!assets.has(filename)) assets.set(filename, code);
    return `${INLINE_SCRIPT_PREFIX}${filename}`;
  };

  const edits: { start: number; end: number; replacement: string }[] = [];
  const bodyTailChunks: string[] = [];
  // The first in-place script (the theme bootstrap) blocks first paint but sits behind the
  // inlined critical CSS. Preload it from the top of <head> so it costs no extra round trip.
  let preloadPending = headInsertOffset !== null;

  for (const script of scripts) {
    if (script.bodyTail) {
      if (script.code.trim().length > 0) bodyTailChunks.push(script.code);
      edits.push({ start: script.start, end: script.end, replacement: "" });
      continue;
    }
    const src = registerAsset(script.code);
    if (preloadPending && headInsertOffset !== null && headInsertOffset <= script.start) {
      edits.push({
        start: headInsertOffset,
        end: headInsertOffset,
        replacement: `<link rel="preload" as="script" href="${src}"/>`,
      });
      preloadPending = false;
    }
    const preservedAttrs = script.attrs
      .filter(({ name }) => name !== "type" && name !== "src" && name !== "nonce")
      .map(({ name, value }) => (value === "" ? ` ${name}` : ` ${name}="${escapeHtmlAttr(value)}"`))
      .join("");
    edits.push({
      start: script.start,
      end: script.end,
      replacement: `<script${preservedAttrs} src="${src}"></script>`,
    });
  }

  let tailInsertOffset: number | null = null;
  let tailTag = "";
  if (bodyTailChunks.length > 0) {
    const coalesced = bodyTailChunks.join("\n;\n");
    const src = registerAsset(coalesced);
    tailTag = `<script src="${src}"></script>`;
    tailInsertOffset = bodyEndOffset ?? html.length;
  }

  edits.sort((a, b) => a.start - b.start);
  let rewritten = "";
  let cursor = 0;
  let tailInserted = false;
  for (const edit of edits) {
    if (tailInsertOffset !== null && !tailInserted && tailInsertOffset <= edit.start) {
      rewritten += html.slice(cursor, tailInsertOffset) + tailTag;
      cursor = tailInsertOffset;
      tailInserted = true;
    }
    rewritten += html.slice(cursor, edit.start) + edit.replacement;
    cursor = edit.end;
  }
  if (tailInsertOffset !== null && !tailInserted) {
    rewritten += html.slice(cursor, tailInsertOffset) + tailTag + html.slice(tailInsertOffset);
  } else {
    rewritten += html.slice(cursor);
  }

  assertNoExecutableInlineScripts(rewritten);
  return { html: rewritten, externalizedCount: scripts.length };
}

async function collectFunctionsSourceDigests(repoRoot: string): Promise<string[]> {
  const functionsDir = join(repoRoot, "functions");
  const entries = (await readdir(functionsDir, { recursive: true, withFileTypes: true }))
    .filter((entry) => {
      if (!entry.isFile()) return false;
      const fullRel = join(entry.parentPath, entry.name).slice(functionsDir.length + 1).replaceAll("\\", "/");
      if (fullRel.includes("__tests__/") || /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(fullRel)) return false;
      return /\.(?:[cm]?[jt]sx?|json)$/.test(fullRel);
    })
    .map((entry) => join(entry.parentPath, entry.name).slice(functionsDir.length + 1).replaceAll("\\", "/"))
    .sort();
  return Promise.all(
    entries.map(async (rel) => `fn:${rel}:${sha256Hex(await readFile(join(functionsDir, rel)))}`),
  );
}

export interface HtmlBatchResult {
  digestEntries: [string, string][];
  assets: [string, string][];
  savedBytes: number;
}

export async function processHtmlFilesBatch(root: string, files: readonly string[]): Promise<HtmlBatchResult> {
  const assets = new Map<string, string>();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const digestEntries: [string, string][] = [];
  let savedBytes = 0;

  for (const file of files) {
    try {
      const fullPath = join(root, file);
      const html = decoder.decode(await readFile(fullPath));
      // externalizeHtmlInlineScripts runs the strict double-parse5
      // assertNoExecutableInlineScripts re-parse inside every worker.
      const { html: rewritten } = externalizeHtmlInlineScripts(html, assets);
      if (rewritten !== html) {
        savedBytes += Buffer.byteLength(html, "utf8") - Buffer.byteLength(rewritten, "utf8");
        await writeFile(fullPath, rewritten, "utf8");
      }
      digestEntries.push([file, `html:${file.replaceAll("\\", "/")}:${sha256Hex(rewritten)}`]);
    } catch (error) {
      throw new Error(`${file}: ${error}`, { cause: error });
    }
  }

  return { digestEntries, assets: Array.from(assets.entries()), savedBytes };
}

export function markExportScriptsWorkerCount(fileCount: number, requestedWorkers?: number): number {
  if (fileCount <= 0) return 1;
  if (requestedWorkers !== undefined) {
    if (!Number.isSafeInteger(requestedWorkers) || requestedWorkers < 1) {
      throw new Error(`Invalid mark-export-scripts worker count: ${requestedWorkers}`);
    }
    return Math.min(requestedWorkers, fileCount);
  }
  const envRaw = process.env.PHAROS_MARK_EXPORT_SCRIPTS_WORKERS;
  if (envRaw !== undefined && envRaw.trim() !== "") {
    const parsed = Number(envRaw);
    if (!Number.isSafeInteger(parsed) || parsed < 1) {
      throw new Error("PHAROS_MARK_EXPORT_SCRIPTS_WORKERS must be a positive integer.");
    }
    return Math.min(parsed, fileCount);
  }
  if (fileCount < 8) return 1;
  return Math.max(1, Math.min(4, availableParallelism(), fileCount));
}

function partitionHtmlFilesBySize(root: string, files: readonly string[], poolSize: number): string[][] {
  const weighted = files
    .map((file) => ({ file, size: statSync(join(root, file)).size }))
    .sort((left, right) => right.size - left.size || (left.file < right.file ? -1 : left.file > right.file ? 1 : 0));
  const partitions = Array.from({ length: poolSize }, () => ({ bytes: 0, files: [] as string[] }));
  for (const entry of weighted) {
    let lightest = partitions[0]!;
    for (let index = 1; index < partitions.length; index += 1) {
      if (partitions[index]!.bytes < lightest.bytes) lightest = partitions[index]!;
    }
    lightest.files.push(entry.file);
    lightest.bytes += entry.size;
  }
  return partitions.map((partition) => partition.files).filter((partition) => partition.length > 0);
}

async function runHtmlFilesInWorkers(root: string, files: readonly string[], poolSize: number): Promise<HtmlBatchResult[]> {
  const partitions = partitionHtmlFilesBySize(root, files, poolSize);
  const workers: Worker[] = [];
  try {
    const pending = partitions.map((partition) => {
      // scripts/maintenance/mark-export-scripts-worker.mjs registers tsx in
      // the worker before importing this module, matching critical-css-worker.mjs.
      const worker = new Worker(new URL("./mark-export-scripts-worker.mjs", import.meta.url), {
        workerData: { root, files: partition },
      });
      workers.push(worker);
      return new Promise<HtmlBatchResult>((resolve, reject) => {
        let received = false;
        worker.once("message", (result: HtmlBatchResult) => {
          received = true;
          resolve(result);
        });
        worker.once("error", reject);
        worker.once("messageerror", reject);
        worker.once("exit", (code) => {
          if (!received) reject(new Error(`mark-export-scripts worker exited without results (code ${code}).`));
        });
      });
    });
    return await Promise.all(pending);
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
  }
}

export async function markExportScripts(
  root: string,
  { repoRoot = process.cwd(), workers }: { repoRoot?: string; workers?: number } = {},
): Promise<{
  htmlCount: number;
  externalizedFiles: number;
  savedBytes: number;
  releaseSalt: string;
}> {
  const start = performance.now();
  const exported = (await readdir(root, { recursive: true })).sort();
  const files = exported.filter((file) => /\.html$/i.test(file));
  const markdownFiles = exported.filter((file) => /\.md$/i.test(file));
  if (!files.length) throw new Error("No exported HTML");

  const poolSize = markExportScriptsWorkerCount(files.length, workers);
  const batchResults = poolSize === 1
    ? [await processHtmlFilesBatch(root, files)]
    : await runHtmlFilesInWorkers(root, files, poolSize);

  const assets = new Map<string, string>();
  const htmlDigestByFile = new Map<string, string>();
  let savedBytes = 0;
  for (const batch of batchResults) {
    savedBytes += batch.savedBytes;
    for (const [file, digestLine] of batch.digestEntries) {
      htmlDigestByFile.set(file, digestLine);
    }
    for (const [filename, content] of batch.assets) {
      const existing = assets.get(filename);
      if (existing === undefined) {
        assets.set(filename, content);
      } else if (existing !== content) {
        throw new Error(`Hash collision for externalized inline script ${filename}`);
      }
    }
  }

  const digestLines: string[] = [];
  for (const file of files) {
    const line = htmlDigestByFile.get(file);
    if (!line) throw new Error(`Missing HTML digest result for ${file}`);
    digestLines.push(line);
  }

  const mdDigests = await Promise.all(
    markdownFiles.map(async (file) => `md:${file.replaceAll("\\", "/")}:${sha256Hex(await readFile(join(root, file)))}`),
  );
  digestLines.push(...mdDigests);

  const headersPath = existsSync(join(root, "_headers"))
    ? join(root, "_headers")
    : join(repoRoot, "public/_headers");
  digestLines.push(`headers:${sha256Hex(await readFile(headersPath))}`);
  digestLines.push(`site-csp:${sha256Hex(await readFile(join(repoRoot, "shared/lib/site-csp.ts")))}`);
  const releaseMarkerPath = join(root, "__pharos_release.json");
  if (existsSync(releaseMarkerPath)) {
    digestLines.push(`release:${sha256Hex(await readFile(releaseMarkerPath))}`);
  }
  // Partition the POP cache per commit even when two releases export identical bytes.
  if (process.env.GITHUB_SHA) digestLines.push(`github-sha:${process.env.GITHUB_SHA}`);
  digestLines.push(...await collectFunctionsSourceDigests(repoRoot));

  if (assets.size > 0) {
    const inlineDir = join(root, INLINE_SCRIPT_DIR);
    await mkdir(inlineDir, { recursive: true });
    await Promise.all(
      Array.from(assets.entries(), ([filename, content]) => writeFile(join(inlineDir, filename), content, "utf8")),
    );
  }

  const releaseSalt = sha256Hex(digestLines.join("\n")).slice(0, 20);
  const manifestSource = JSON.stringify({ v: 2, releaseSalt });
  parseReleaseSaltManifest(manifestSource);
  await writeFile(join(root, CSP_INVENTORY_FILE), manifestSource, "utf8");

  console.log(
    `[mark-export-scripts] ${files.length} HTML, ${markdownFiles.length} MD, ${assets.size} externalized script(s), `
    + `${savedBytes} HTML bytes saved, ${poolSize} worker(s), salt=${releaseSalt}, ${(performance.now() - start).toFixed(0)} ms`,
  );
  return { htmlCount: files.length, externalizedFiles: assets.size, savedBytes, releaseSalt };
}

const USAGE = "Usage: node --import tsx scripts/maintenance/mark-export-scripts.ts [--workers N]";
if (isMainThread) {
  runDirectCli(import.meta.url, async () => {
    const { values } = parseStrictCliArgs(process.argv.slice(2), {
      options: { workers: { type: "string" } },
    });
    if (writeCliHelpIfRequested(values, USAGE)) return;
    const workers = values.workers !== undefined
      ? parseCliInteger(values.workers, { name: "--workers", min: 1 })
      : undefined;
    await markExportScripts("out", { workers });
  }, { label: "mark-export-scripts", usage: USAGE });
}
