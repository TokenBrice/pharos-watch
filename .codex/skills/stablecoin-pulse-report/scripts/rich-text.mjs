import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const POLICY_CACHE = new Map();

// Parse inertly, then reconstruct only the documented editorial vocabulary.
export function allowlistedRichText(value, field) {
  const fragment = JSDOM.fragment(value);
  const escape = text => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
  const render = node => {
    if (node.nodeType === 3) return escape(node.textContent);
    if (node.nodeType === 8) return '';
    const tag = node.localName;
    if (!['b', 'i', 'a'].includes(tag) || node.namespaceURI !== 'http://www.w3.org/1999/xhtml') {
      throw new Error(`content.json: ${field} contains unsupported rich-text markup`);
    }
    if ([...node.attributes].some(attribute => tag !== 'a' || attribute.name !== 'href')) {
      throw new Error(`content.json: ${field} contains unsupported rich-text attributes`);
    }
    let href = '';
    if (tag === 'a') {
      let url;
      try { url = new URL(node.getAttribute('href')); } catch { throw new Error(`content.json: ${field} link must be HTTPS`); }
      if (url.protocol !== 'https:') throw new Error(`content.json: ${field} link must be HTTPS`);
      href = ` href="${escape(url.href)}"`;
    }
    return `<${tag}${href}>${[...node.childNodes].map(render).join('')}</${tag}>`;
  };
  return [...fragment.childNodes].map(render).join('');
}

/**
 * Enforce the rich-text contract at every editorial HTML position. Mutates the
 * parsed content into its canonical allowlisted form and throws on active or
 * unsupported markup, so the builder and its tests share one boundary.
 */
export function validateEditorialContent(content) {
  const sections = Object.fromEntries(content.sections.map(section => [section.id, section]));
  for (const field of ['tldr', 'watch']) content[field] = content[field].map((value, i) => allowlistedRichText(value, `${field}[${i}]`));
  for (const id of ['movers', 'launches', 'stress', 'market']) {
    const section = sections[id];
    if (id === 'movers') section.rows.forEach((row, i) => { row.why = allowlistedRichText(row.why, `sections.movers.rows[${i}].why`); });
    else section.items = section.items.map((value, i) => allowlistedRichText(value, `sections.${section.id}.items[${i}]`));
  }
  content.annex.blocks.forEach((block, i) => { block.body = allowlistedRichText(block.body, `annex.blocks[${i}].body`); });
  content.annex.methodology = allowlistedRichText(content.annex.methodology, 'annex.methodology');
  return content;
}

async function loadEditorialPolicy(rootDir) {
  const key = path.resolve(rootDir);
  if (POLICY_CACHE.has(key)) return POLICY_CACHE.get(key);
  const styleDoc = await fs.readFile(path.join(key, 'docs/editorial-style.md'), 'utf8');
  const match = styleDoc.match(/```json editorial-policy\r?\n([\s\S]*?)\r?\n```/);
  if (!match) throw new Error('docs/editorial-style.md is missing the fenced editorial-policy JSON block');
  const policy = JSON.parse(match[1]);
  const compiled = {
    version: policy.version,
    rules: policy.rules.map((rule) => ({
      ...rule,
      weeklySeverity: rule.severity?.byRegister?.weekly ?? rule.severity?.default ?? 'off',
      // eslint-disable-next-line security/detect-non-literal-regexp -- patterns come from the authored docs/editorial-style.md policy block.
      compiledPatterns: rule.patterns.map((p) => new RegExp(p.source, p.flags)),
    })),
  };
  POLICY_CACHE.set(key, compiled);
  return compiled;
}

function trimTrailingCitationSuffix(text) {
  let substantive = text.trimEnd();
  const suffix = /(?:\s+|^)(?:\((?:sources?|citations?):[^()\n]*\)|(?:sources?|citations?):\s*(?:https?:\/\/\S+|\[[^\]]+\]\([^)]+\)|[^\n]+)|\[[\d,\s\-\u2013\u2014]+\]|https?:\/\/\S+)\s*$/iu;
  while (suffix.test(substantive)) substantive = substantive.replace(suffix, '').trimEnd();
  return substantive;
}

function closerHaystack(text) {
  const substantiveText = trimTrailingCitationSuffix(text);
  const paragraphs = substantiveText.split(/\n{2,}/).filter((paragraph) => paragraph.trim().length > 0);
  const lastParagraph = paragraphs[paragraphs.length - 1] ?? '';
  const paragraphOffset = substantiveText.lastIndexOf(lastParagraph);
  const sentences = lastParagraph.split(/(?<=[.!?])\s+/).filter((sentence) => sentence.trim().length > 0);
  const lastSentence = sentences[sentences.length - 1] ?? lastParagraph;
  const sentenceOffset = lastParagraph.lastIndexOf(lastSentence);
  return {
    text: lastSentence,
    offset: (paragraphOffset < 0 ? 0 : paragraphOffset) + (sentenceOffset < 0 ? 0 : sentenceOffset),
  };
}

function isShortTitleLikeField(field, text) {
  if (!field || text.trim().length > 120) return false;
  return /(?:^|[-_.\[])(?:title|heading|headline|label|name|hook|tag)(?:$|[-_.\]])/iu.test(field);
}

const PULSE_MECHANICAL_ADVISORIES = [
  {
    id: 'pulse-double-sign',
    patterns: [
      /\b(?:fell|lost|dropped|declined|shrank|shed|down)\s+[\u2212-]\u2060?(?:[$€£¥₹]?\d)/giu,
      /\b(?:rose|gained|added|grew|up)\s+\+\u2060?(?:[$€£¥₹]?\d)/giu,
    ],
    advice: 'Drop the redundant sign after a directional verb (write "fell $15.85B" or "Ethereum −$5.50B", not "fell −$15.85B").',
  },
  {
    id: 'pulse-eth-chain-shorthand',
    patterns: [
      /(?:\bon\s+ETH\b|\bETH\s+[+\u2212-]\u2060?\$|\bETH\s+(?:USDT|USDC|USDS|USDe|DAI|PYUSD|RLUSD|USD1|[Bb]urns?|[Mm]ints?|[Rr]edemptions?|[Oo]utflows?|[Ii]nflows?|[Tt]reasury|[Ss]upply|[Ll]ogs?)\b)/gu,
    ],
    advice: 'Write "Ethereum" for the blockchain; reserve "ETH" for the ether asset.',
  },
];

function extractRichText(value) {
  const fragment = JSDOM.fragment(value);
  const links = [...fragment.querySelectorAll('a[href]')].map((node) => node.getAttribute('href')).filter(Boolean);
  return { text: fragment.textContent ?? '', links };
}

function collectPulseAuditTargets(content) {
  const fields = [];
  const urls = [];
  const pushPlain = (field, value) => {
    if (typeof value === 'string' && value.trim()) fields.push({ field, text: value });
  };
  const pushRich = (field, value) => {
    if (typeof value !== 'string' || !value.trim()) return;
    const { text, links } = extractRichText(value);
    if (text.trim()) fields.push({ field, text });
    for (const url of links) urls.push({ field, url });
  };

  for (const key of ['title', 'subtitle', 'window', 'footer']) pushPlain(key, content[key]);
  (content.kpis ?? []).forEach((kpi, i) => {
    pushPlain(`kpis[${i}].label`, kpi.label);
    pushPlain(`kpis[${i}].value`, kpi.value);
    pushPlain(`kpis[${i}].delta`, kpi.delta);
  });
  (content.tldr ?? []).forEach((item, i) => pushRich(`tldr[${i}]`, item));
  (content.watch ?? []).forEach((item, i) => pushRich(`watch[${i}]`, item));
  for (const section of content.sections ?? []) {
    pushPlain(`sections.${section.id}.title`, section.title);
    if (section.id === 'movers') {
      (section.rows ?? []).forEach((row, i) => {
        pushPlain(`sections.movers.rows[${i}].asset`, row.asset);
        pushPlain(`sections.movers.rows[${i}].delta`, row.delta);
        pushPlain(`sections.movers.rows[${i}].pct`, row.pct);
        pushRich(`sections.movers.rows[${i}].why`, row.why);
      });
    } else {
      (section.items ?? []).forEach((item, i) => pushRich(`sections.${section.id}.items[${i}]`, item));
    }
  }
  (content.chartAnnotations ?? []).forEach((ann, i) => pushPlain(`chartAnnotations[${i}].label`, ann.label));
  pushPlain('annex.title', content.annex?.title);
  (content.annex?.blocks ?? []).forEach((block, i) => {
    pushPlain(`annex.blocks[${i}].tag`, block.tag);
    pushPlain(`annex.blocks[${i}].heading`, block.heading);
    pushRich(`annex.blocks[${i}].body`, block.body);
    (block.sources ?? []).forEach((source, j) => {
      if (typeof source?.url === 'string' && source.url.trim()) {
        urls.push({ field: `annex.blocks[${i}].sources[${j}].url`, url: source.url });
      }
    });
  });
  pushRich('annex.methodology', content.annex?.methodology);
  return { fields, urls };
}

async function loadEvidenceCorpus(workDir) {
  if (!workDir) return { checked: false, corpus: '' };
  const researchDir = path.join(workDir, 'research');
  let entries;
  try { entries = await fs.readdir(researchDir, { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return { checked: false, corpus: '' }; throw error; }

  const parts = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    parts.push(await fs.readFile(path.join(researchDir, entry.name), 'utf8'));
  }
  const dataDir = path.join(workDir, 'data');
  for (const name of ['brief.md', 'digests.md', 'large-mints.json', 'blacklist-summary.json', 'depegs.json']) {
    try { parts.push(await fs.readFile(path.join(dataDir, name), 'utf8')); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  return { checked: true, corpus: parts.join('\n').replaceAll('\\/', '/') };
}

/**
 * Audit Pulse content against the canonical `docs/editorial-style.md` (`weekly`
 * register) policy, Pulse mechanical advisories, and (when `<workDir>/research`
 * exists) URL provenance against collected research and Pharos data files.
 *
 * @param {any} content
 * @param {{ rootDir?: string, workDir?: string }} [options]
 */
export async function auditPulseContent(content, { rootDir = DEFAULT_ROOT, workDir = '' } = {}) {
  const policy = await loadEditorialPolicy(rootDir);
  const { fields, urls } = collectPulseAuditTargets(content);
  const hard = [];
  const advisory = [];

  for (const { field, text } of fields) {
    for (const rule of policy.rules) {
      if (rule.weeklySeverity === 'off') continue;
      if (rule.closerOnly && isShortTitleLikeField(field, text)) continue;
      const haystack = rule.closerOnly ? closerHaystack(text) : { text, offset: 0 };
      if (!haystack.text.length) continue;

      for (const pattern of rule.compiledPatterns) {
        for (const match of haystack.text.matchAll(pattern)) {
          const matchIndex = match.index ?? 0;
          // Honor editorial-style's `numeric-sign` exception for currency-prefixed signed amounts (e.g. `−$15.85B`, `−⁠$15.85B`).
          if (rule.id === 'no-minus-as-dash' && /^\u2212\u2060?[$€£¥₹]\d/.test(haystack.text.slice(matchIndex))) continue;
          const finding = {
            ruleId: rule.id,
            severity: rule.weeklySeverity,
            field,
            excerpt: match[0],
            index: haystack.offset + matchIndex,
            advice: rule.replacementAdvice,
          };
          if (rule.weeklySeverity === 'hard') hard.push(finding);
          else advisory.push(finding);
        }
      }
    }

    for (const check of PULSE_MECHANICAL_ADVISORIES) {
      for (const pattern of check.patterns) {
        for (const match of text.matchAll(pattern)) {
          advisory.push({
            ruleId: check.id,
            severity: 'advisory',
            field,
            excerpt: match[0],
            index: match.index ?? 0,
            advice: check.advice,
          });
        }
      }
    }
  }

  const evidence = await loadEvidenceCorpus(workDir);
  const unverifiedUrls = [];
  if (evidence.checked) {
    for (const { field, url } of urls) {
      let parsed;
      try { parsed = new URL(url); } catch { unverifiedUrls.push({ field, url }); continue; }
      const host = parsed.hostname.replace(/^www\./, '');
      if (host === 'pharos.watch') continue;
      const candidates = new Set([url, parsed.href]);
      if (url.endsWith('/')) candidates.add(url.slice(0, -1));
      if (parsed.href.endsWith('/')) candidates.add(parsed.href.slice(0, -1));
      if (![...candidates].some((candidate) => evidence.corpus.includes(candidate))) {
        unverifiedUrls.push({ field, url });
      }
    }
  }

  return {
    policyVersion: policy.version,
    hard,
    advisory,
    provenanceChecked: evidence.checked,
    unverifiedUrls,
  };
}
