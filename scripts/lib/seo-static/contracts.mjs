import fs from "node:fs";
import { CHAIN_CONTRACT_TABLE_PILOTS } from "../../../src/lib/presentation-pilots.mjs";
import { decodeHtml } from "../seo-html-parse.mjs";
import { readCheckedInCoin } from "./inputs.mjs";
import {
  collectElementTags,
  elementOuterHtml,
  extractMarkupText,
  formatIdList,
  openingElementTags,
  stripNonElementMarkup,
} from "./markup.mjs";

// C3/C6 exported-artifact sentinels. The full expected deployment sets stay in
// the registry-iterating Vitest suites; this guard proves the built HTML keeps
// their text and destinations wired, without a second hand-authored inventory.
const CONTRACT_FOLD_PROFILE_ROUTES = ["/stablecoin/usdt-tether/", "/stablecoin/usdc-circle/"];
const CHAIN_CONTRACT_TABLE_ROW_LIMIT = 20;

/** C6 hub rows deep-link to the profile's Contracts module, never a per-row id. */
const CONTRACT_MODULE_ANCHOR_ID = "contracts";

const ATTRIBUTE_VALUE_PATTERNS = {
  id: /\bid="([^"]*)"/g,
  href: /\bhref="([^"]*)"/g,
};

function attributeValues(html, attribute) {
  const pattern = ATTRIBUTE_VALUE_PATTERNS[attribute];
  return [...html.matchAll(pattern)].map((match) => decodeHtml(match[1]));
}

/**
 * Element text for the whole document. `extractVisibleText` is `<main>`-scoped
 * and skips `hidden` subtrees, but a prerendered profile's streamed dossier
 * (which owns the Contracts card) is emitted after `</main>` inside a `hidden`
 * segment that hydration reveals. Reading that raw element text with scripts
 * and templates removed is the artifact check C3/C6 ask for; inline RSC JSON can
 * never match because it lives in `<script>`.
 */
function extractDocumentText(html) {
  return decodeHtml(stripNonElementMarkup(html).replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

/** Outer HTML of the in-flow `Contract addresses` fold, or null when absent. */
function findContractAddressFold(html) {
  const stripped = stripNonElementMarkup(html);
  const tags = collectElementTags(stripped);
  const folds = openingElementTags(tags, (tag) => tag.name === "details" && tag.attrs.has("data-module-fold"));
  for (const { index } of folds) {
    const outer = elementOuterHtml(stripped, tags, index);
    const summary = /<summary\b[^>]*>([\s\S]*?)<\/summary>/i.exec(outer);
    if (summary && extractMarkupText(summary[1]).startsWith("Contract addresses")) return outer;
  }
  return null;
}

/**
 * C3: every profile keeps the complete recorded deployment set in the closed
 * `Contract addresses` fold as exact, plain address text.
 * C6: the three pilot hubs keep their bounded table, report a truthful
 * `shown/total`, and every row links to the target profile's `#contracts`
 * module, which must exist exactly once. The complete profile directory stays
 * as the overflow path.
 */
export function validateContractDeploymentSurfaces(pageRecords, errors, warnings) {
  const filePathByRoute = new Map(
    pageRecords
      .filter((record) => record.filePath)
      .map((record) => [record.route, record.filePath]),
  );
  const htmlCache = new Map();
  const getHtml = (route) => {
    if (htmlCache.has(route)) return htmlCache.get(route);
    const filePath = filePathByRoute.get(route);
    const html = filePath && fs.existsSync(filePath) ? fs.readFileSync(filePath, "utf8") : undefined;
    htmlCache.set(route, html);
    return html;
  };

  for (const route of CONTRACT_FOLD_PROFILE_ROUTES) {
    const html = getHtml(route);
    if (!html) continue;
    const coinId = route.split("/")[2];
    const coin = readCheckedInCoin(coinId);
    const contracts = coin?.contracts ?? [];
    if (contracts.length === 0) {
      warnings.push(`${route}: no checked-in contract deployment for the contract-fold sentinel`);
      continue;
    }

    const foldHtml = findContractAddressFold(html);
    if (!foldHtml) {
      errors.push(`${route}: contract address fold summary missing`);
      continue;
    }
    const foldText = extractDocumentText(foldHtml);
    const missingAddresses = contracts
      .map((contract) => contract.address)
      .filter((address) => !foldText.includes(address));
    if (missingAddresses.length > 0) {
      errors.push(
        `${route}: contract address fold omits ${missingAddresses.length} of ${contracts.length} recorded addresses (${formatIdList(missingAddresses)})`,
      );
    }
    const previewChain = contracts[0]?.chain;
    if (
      previewChain
      && !html.includes(`href="/chains/${previewChain}"`)
      && !html.includes(`href="/chains/${previewChain}/"`)
    ) {
      errors.push(`${route}: preview chain destination /chains/${previewChain} lost`);
    }
  }

  for (const { chain, chainName } of CHAIN_CONTRACT_TABLE_PILOTS) {
    const route = `/chains/${chain}/`;
    const html = getHtml(route);
    if (!html) continue;
    const heading = `Recorded contract addresses on ${chainName}`;
    const visibleText = extractDocumentText(html);
    if (!visibleText.includes(heading)) {
      errors.push(`${route}: "${heading}" missing`);
      continue;
    }

    const sectionStart = html.indexOf('id="chain-contract-addresses"');
    if (sectionStart < 0) {
      errors.push(`${route}: #chain-contract-addresses section missing`);
      continue;
    }
    const sectionEnd = html.indexOf("</section>", sectionStart);
    const sectionHtml = html.slice(sectionStart, sectionEnd < 0 ? undefined : sectionEnd);
    const columnHeaders = sectionHtml.match(/scope="col"/g)?.length ?? 0;
    if (columnHeaders !== 4) {
      errors.push(`${route}: contract table has ${columnHeaders} column headers, expected 4`);
    }

    const caption = visibleText.match(/Showing (\d+) of (\d+) recorded deployments/);
    if (!caption) {
      errors.push(`${route}: contract table caption missing`);
    } else {
      const shown = Number(caption[1]);
      const total = Number(caption[2]);
      if (shown > CHAIN_CONTRACT_TABLE_ROW_LIMIT || total < shown) {
        errors.push(`${route}: contract table reports ${shown} of ${total} recorded deployments`);
      } else if (shown !== Math.min(total, CHAIN_CONTRACT_TABLE_ROW_LIMIT)) {
        errors.push(`${route}: contract table preview bound is not applied (${shown} of ${total})`);
      }
    }

    const destinations = [...sectionHtml.matchAll(/href="(\/stablecoin\/[^"#]+)#([^"]*)"/g)];
    if (destinations.length === 0) {
      errors.push(`${route}: no contract table destinations to recorded profile modules`);
    }
    if (caption && destinations.length !== Number(caption[1])) {
      errors.push(`${route}: contract table shows ${caption[1]} rows but links ${destinations.length} destinations`);
    }

    for (const [, href, fragment] of destinations) {
      if (fragment !== CONTRACT_MODULE_ANCHOR_ID) {
        errors.push(`${route}: contract table destination ${href}#${fragment} does not target #${CONTRACT_MODULE_ANCHOR_ID}`);
        continue;
      }
      const targetRoute = `${href.replace(/\/+$/, "")}/`;
      const targetHtml = getHtml(targetRoute);
      if (!targetHtml) {
        errors.push(`${route}: contract table destination ${targetRoute} is not part of the export`);
        continue;
      }
      const matches = attributeValues(targetHtml, "id").filter((value) => value === CONTRACT_MODULE_ANCHOR_ID).length;
      if (matches !== 1) {
        errors.push(`${route}: contract table destination ${targetRoute}#${CONTRACT_MODULE_ANCHOR_ID} resolves to ${matches} ids`);
      }
    }

    if (html.indexOf('aria-labelledby="chain-deployment-anchors-heading"') < 0) {
      errors.push(`${route}: complete profile directory missing, so contract table overflow has no destination`);
    }
  }
}
