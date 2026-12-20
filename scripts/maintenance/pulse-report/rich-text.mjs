import fs from 'node:fs/promises';
import path from 'node:path';
import { EDITORIAL_STYLE_VERSION, scanEditorialText } from '@shared/lib/editorial-style';
import { JSDOM } from 'jsdom';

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
 * @param {{ workDir?: string }} [options]
 */
export async function auditPulseContent(content, { workDir = '' } = {}) {
  const { fields, urls } = collectPulseAuditTargets(content);
  const hard = [];
  const advisory = [];

  for (const { field, text } of fields) {
    for (const finding of scanEditorialText(text, { register: 'weekly', field })) {
      // The numeric-sign exception applies only to the matched signed currency amount.
      if (finding.ruleId === 'no-minus-as-dash' && /^\u2212\u2060?[$€£¥₹]\d/.test(text.slice(finding.index))) continue;
      if (finding.severity === 'hard') hard.push(finding);
      else advisory.push(finding);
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
    policyVersion: EDITORIAL_STYLE_VERSION,
    hard,
    advisory,
    provenanceChecked: evidence.checked,
    unverifiedUrls,
  };
}
