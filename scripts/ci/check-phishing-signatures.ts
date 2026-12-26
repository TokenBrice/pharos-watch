#!/usr/bin/env node
/** Scan inline scripts and emitted JavaScript assets in the static Pages artifact. */

import fs from "node:fs";
import path from "node:path";
import { walkOutFiles } from "../lib/seo-sitemap.mjs";

const OUT_DIR = path.resolve("out");

/** Routes that are permitted to carry specific patterns inline. */
const ALLOWLIST = new Map<string, Set<string>>([
  // example shape:
  // ["api/index.html", new Set(["url-hash-token-extraction"])],
]);

interface Signature {
  id: string;
  severity: "red";
  test: (script: string) => boolean;
}

const TOKEN_GLOBAL: Signature = {
  id: "token-shaped-window-global",
  severity: "red",
  test: (script) => /window\.__[A-Z][A-Z0-9_]*(TOKEN|KEY|SECRET|AUTH)__/.test(script),
};

// Chunks bundle unrelated modules. Match a credential read or wallet approval
// locally, never unrelated mentions of routing, keys or wallet sign-in.
const CHUNK_SIGNATURES: Signature[] = [
  TOKEN_GLOBAL,
  {
    id: "hash-credential-read",
    severity: "red",
    test: (script) =>
      /URLSearchParams\s*\(\s*(?:window\.)?location\.hash[\s\S]{0,180}\.get\s*\(\s*["'](?:(?:access_|refresh_|id_)?token|api_?key|secret|otp|auth)["']/i.test(script),
  },
  {
    id: "wallet-approval-request",
    severity: "red",
    test: (script) =>
      /["']eth_sendTransaction["'][\s\S]{0,512}(?:0x(?:095ea7b3|a22cb465)|setApprovalForAll)/i.test(script),
  },
];

const INLINE_SIGNATURES: Signature[] = [
  {
    id: "history-replacestate-near-credential",
    severity: "red",
    test: (script) =>
      /history\.replaceState/.test(script) && /\b(verify|token|auth|key|session|otp|magic)\b/i.test(script),
  },
  {
    id: "url-hash-token-extraction",
    severity: "red",
    test: (script) => /URLSearchParams\s*\(/.test(script) && /(window\.)?location\.hash/.test(script),
  },
  TOKEN_GLOBAL,
  {
    id: "phishing-kit-shape",
    severity: "red",
    // The textbook structure: try{...read hash...replaceState...}
    test: (script) => /try\s*\{[\s\S]*location\.hash[\s\S]*replaceState[\s\S]*\}\s*catch/.test(script),
  },
];

const INLINE_AND_CHUNK_SIGNATURES: Signature[] = [
  ...INLINE_SIGNATURES,
  ...CHUNK_SIGNATURES.filter((sig) => sig !== TOKEN_GLOBAL),
];

const INLINE_SUITE_JS_ASSETS = new Set(["data-bootstrap.js"]);

function isInlineSuiteJsAsset(relativePath: string): boolean {
  return relativePath.startsWith("_next/static/inline/") || INLINE_SUITE_JS_ASSETS.has(relativePath);
}
function hasSrcAttribute(openTag: string): boolean {
  let index = "<script".length;
  while (index < openTag.length) {
    while (index < openTag.length && /[\s/]/.test(openTag[index] ?? "")) index += 1;
    const nameStart = index;
    while (index < openTag.length && /[^\s=/>]/.test(openTag[index] ?? "")) index += 1;
    const name = openTag.slice(nameStart, index).toLowerCase();
    if (!name) {
      index += 1;
      continue;
    }
    while (index < openTag.length && /\s/.test(openTag[index] ?? "")) index += 1;
    if (openTag[index] !== "=") {
      index += 1;
      continue;
    }
    index += 1;
    while (index < openTag.length && /\s/.test(openTag[index] ?? "")) index += 1;
    const quote = openTag[index];
    if (quote === "\"" || quote === "'") {
      index += 1;
      const valueEnd = openTag.indexOf(quote, index);
      index = valueEnd < 0 ? openTag.length : valueEnd + 1;
    } else {
      while (index < openTag.length && /[^\s>]/.test(openTag[index] ?? "")) index += 1;
    }
    if (name === "src") {
      return true;
    }
  }
  return false;
}

// Matches HTML comments so `<script>` inside comments is skipped cleanly, or
// an actual `<script` tag opening (case-insensitively without copying/lowercasing
// the full HTML document, keeping indexes aligned with `html`).
const COMMENT_OR_SCRIPT_OPEN_PATTERN = /<!--(?:>|->|[\s\S]*?--!?>)|<script(?=[\s/>]|$)/gi;
const SCRIPT_CLOSE_PATTERN = /<\/script/gi;

function extractInlineScripts(html: string): string[] {
  const scripts: string[] = [];
  COMMENT_OR_SCRIPT_OPEN_PATTERN.lastIndex = 0;
  let match = COMMENT_OR_SCRIPT_OPEN_PATTERN.exec(html);
  while (match) {
    if (match[0].startsWith("<!--")) {
      match = COMMENT_OR_SCRIPT_OPEN_PATTERN.exec(html);
      continue;
    }
    const openStart = match.index;
    const openEnd = html.indexOf(">", openStart + "<script".length);
    if (openEnd < 0) break;
    SCRIPT_CLOSE_PATTERN.lastIndex = openEnd + 1;
    const closeMatch = SCRIPT_CLOSE_PATTERN.exec(html);
    if (!closeMatch) break;
    const closeStart = closeMatch.index;

    const openTag = html.slice(openStart, openEnd + 1);
    if (!hasSrcAttribute(openTag)) {
      const body = html.slice(openEnd + 1, closeStart);
      if (body.trim().length > 0) {
        scripts.push(body);
      }
    }
    COMMENT_OR_SCRIPT_OPEN_PATTERN.lastIndex = closeStart + "</script".length;
    match = COMMENT_OR_SCRIPT_OPEN_PATTERN.exec(html);
  }
  return scripts;
}

function relPath(file: string): string {
  return path.relative(OUT_DIR, file).replace(/\\/g, "/");
}

interface PhishingFinding {
  signature: string;
  severity: "red";
  scriptIndex: number;
  preview: string;
}

function scanFile(file: string): PhishingFinding[] {
  const content = fs.readFileSync(file, "utf8");
  const rel = relPath(file);
  const chunk = file.endsWith(".js");
  const scripts = chunk ? [content] : extractInlineScripts(content);
  const signatures = !chunk
    ? INLINE_SIGNATURES
    : isInlineSuiteJsAsset(rel)
      ? INLINE_AND_CHUNK_SIGNATURES
      : CHUNK_SIGNATURES;
  const findings: PhishingFinding[] = [];
  const allowed = ALLOWLIST.get(rel) ?? new Set();
  for (const [scriptIndex, script] of scripts.entries()) {
    for (const sig of signatures) {
      if (!sig.test(script)) continue;
      if (allowed.has(sig.id)) continue;
      findings.push({
        signature: sig.id,
        severity: sig.severity,
        scriptIndex,
        preview: script.slice(0, 180).replace(/\s+/g, " ").trim(),
      });
    }
  }
  return findings;
}

function main(): void {
  if (!fs.existsSync(OUT_DIR)) {
    console.error(`[check:phishing-signatures] out/ directory missing — run \`npm run build\` first.`);
    process.exit(2);
  }

  const pages = [...walkOutFiles(OUT_DIR, (name) => name.endsWith(".html"))];
  // walkOutFiles skips _next during top-level traversal, so scan root/public scripts and _next/static separately.
  const nextStaticDir = path.join(OUT_DIR, "_next/static");
  const scripts = [
    ...walkOutFiles(OUT_DIR, (name) => name.endsWith(".js")),
    ...(fs.existsSync(nextStaticDir) ? walkOutFiles(nextStaticDir, (name) => name.endsWith(".js")) : []),
  ];
  const violations: Array<{ file: string; findings: PhishingFinding[] }> = [];
  for (const file of [...pages, ...scripts]) {
    const findings = scanFile(file);
    if (findings.length === 0) continue;
    violations.push({ file: relPath(file), findings });
  }

  if (violations.length === 0) {
    console.log(`OK: HTML pages scanned: ${pages.length}, JS files scanned: ${scripts.length}. No phishing-kit signatures.`);
    return;
  }

  console.error("");
  for (const { file, findings } of violations) {
    const kind = file.endsWith(".js") ? "JS asset" : "Inline-script";
    console.error(`✗ ${kind} phishing-kit signatures detected: ${file}`);
    for (const finding of findings) {
      console.error(`    [${finding.severity}] ${finding.signature} (script #${finding.scriptIndex})`);
      console.error(`      → ${finding.preview}…`);
    }
  }
  console.error("");
  console.error("Review the flagged scripts for credential harvesting or unauthorized wallet approvals.");
  console.error(`Total: ${violations.length} file(s) with violations.`);
  process.exit(1);
}

main();
