#!/usr/bin/env node

import { readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse, type DefaultTreeAdapterTypes } from "parse5";
import { CSP_INVENTORY_FILE, htmlDigest, isScriptInsertionPoint, parseCspInventory } from "@shared/lib/site-csp";
import { parseStrictCliArgs, runDirectCli } from "../lib/cli-args.mjs";

export function inlineScriptOffsets(html: string): number[] {
  const document = parse(html, {
    sourceCodeLocationInfo: true,
    scriptingEnabled: true,
    onParseError(error) {
      // These input characters cannot change the script tag boundaries.
      if (error.code === "missing-doctype" || error.code === "control-character-in-input-stream" ||
          error.code === "noncharacter-in-input-stream") return;
      throw new Error(`${error.code} at ${error.startOffset}`);
    },
  });
  const offsets: number[] = [];
  function visit(parent: DefaultTreeAdapterTypes.ParentNode) {
    for (const node of parent.childNodes) {
      if (!("tagName" in node)) continue;
      if (node.attrs.some(({ name }) => name === "nonce")) throw new Error("Unexpected nonce attribute");
      // Template contents live in a detached fragment. Never authorize them.
      if (node.tagName === "template") continue;
      if (node.tagName !== "script") {
        visit(node);
        continue;
      }
      const location = node.sourceCodeLocation;
      if (!location?.startTag || !location.endTag || node.namespaceURI !== "http://www.w3.org/1999/xhtml") {
        throw new Error("Ambiguous script element");
      }
      if (node.attrs.some(({ name }) => name === "src")) continue;
      const pos = location.startTag.startOffset + "<script".length;
      if (!isScriptInsertionPoint(html, pos)) throw new Error("Invalid script source location");
      offsets.push(pos);
    }
  }
  visit(document);
  return offsets.sort((a, b) => a - b);
}

export async function markExportScripts(root: string) {
  const start = performance.now();
  const files = (await readdir(root, { recursive: true })).filter((file) => /\.html$/i.test(file)).sort();
  if (!files.length) throw new Error("No exported HTML");
  const inventory: Record<string, number[]> = {};
  const decoder = new TextDecoder("utf-8", { fatal: true });
  for (const file of files) {
    try {
      const html = decoder.decode(await readFile(join(root, file)));
      const digest = await htmlDigest(html);
      const offsets = inlineScriptOffsets(html);
      // Identical exports (e.g. 404 aliases) share a single digest.
      if (inventory[digest] && inventory[digest].join() !== offsets.join()) throw new Error("Conflicting offsets");
      inventory[digest] = offsets;
    } catch (error) {
      throw new Error(`${file}: ${error}`, { cause: error });
    }
  }
  const source = JSON.stringify(inventory);
  parseCspInventory(source);
  await writeFile(join(root, CSP_INVENTORY_FILE), source);
  console.log(`[mark-export-scripts] ${files.length} HTML, ${Object.keys(inventory).length} digests, ${source.length} bytes, ${(performance.now() - start).toFixed(0)} ms`);
}

runDirectCli(import.meta.url, async () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), { options: {} });
  if (values.help) return console.log("Usage: node --import tsx scripts/maintenance/mark-export-scripts.ts");
  await markExportScripts("out");
}, { label: "mark-export-scripts" });
