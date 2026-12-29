#!/usr/bin/env node
import {
  CliUsageError,
  parseStrictCliArgs,
  runDirectCli,
  writeCliHelpIfRequested,
} from "../lib/cli-args.mjs";
import {
  COIN_SECTIONS,
  diffCoinSemantic,
  queryCoinDossier,
  queryDepegEvents,
  queryDocSection,
  queryMethodologyLane,
  queryReserveAdapter,
  type AdapterQueryResult,
  type CoinDossier,
  type CoinSection,
  type CoinSemanticDiff,
  type DepegQueryResult,
  type DocQueryResult,
  type MethodologyQueryResult,
} from "../lib/stablecoin-evidence-query.ts";

export const DEFAULT_MAX_OUTPUT_BYTES = 16 * 1024;

const USAGE = `Usage: npm run agent:query -- <subcommand> [args] [options]

Bounded, read-only retrieval across stablecoin sources, docs, methodology lanes, depeg events, and reserve adapters.

Subcommands:
  coin <id> [--section base|reserves|compliance|mint|risk|v9|supply|shock|entity|ledger]
            [--expand-proofs] [--diff <base>..<head>] [--json]
  doc <path>[#<anchor>] [--toc] [--json]
  methodology <lane> [--version <v>] [--json]
  depeg [--coin <id>] [--event <id>] [--from <iso> --to <iso>] [--limit 25] [--json]
  adapter <key> [--json]

Options:
  --json     Emit structured JSON output
  -h, --help Show this help`;

export function clampUtf8Output(text: string, maxBytes = DEFAULT_MAX_OUTPUT_BYTES, hint = "use --section <name> or --json for targeted drill-down"): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const footer = `\n... [truncated to ${Math.round(maxBytes / 1024)} KB; ${hint}]\n`;
  const budget = Math.max(0, maxBytes - Buffer.byteLength(footer, "utf8"));
  const buf = Buffer.from(text, "utf8");
  let end = budget;
  // Walk back to avoid splitting a multi-byte UTF-8 sequence.
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  const slice = buf.subarray(0, end).toString("utf8");
  const lastNewline = slice.lastIndexOf("\n");
  const trimmed = lastNewline > budget * 0.6 ? slice.slice(0, lastNewline) : slice;
  return `${trimmed}${footer}`;
}

function formatCoinSectionLines(dossier: CoinDossier, section: CoinSection): string[] {
  const lines: string[] = [];
  switch (section) {
    case "base": {
      lines.push(`## Base (${dossier.base.path})`);
      if (dossier.base.status !== "ok") {
        lines.push(`- ${dossier.base.message}`);
      } else {
        const s = dossier.base.summary!;
        lines.push(
          `- ${String(s.symbol ?? dossier.id)} (${String(s.name ?? "unnamed")}) · status=${String(s.status)} · contracts=${String(s.contractsCount)} · deps=${String(s.dependenciesCount)}`,
          `- IDs: geckoId=${String(s.geckoId ?? "none")}, llamaId=${String(s.llamaId ?? "none")}, variantOf=${String(s.variantOf ?? "none")}`,
        );
        if (Array.isArray(s.chains) && s.chains.length > 0) {
          lines.push(`- Chains (${s.chains.length}): ${s.chains.slice(0, 12).join(", ")}${s.chains.length > 12 ? ` (+${s.chains.length - 12})` : ""}`);
        }
      }
      break;
    }
    case "reserves": {
      lines.push(`## Reserves (${dossier.reserves.path})`);
      if (dossier.reserves.status !== "ok") {
        lines.push(`- ${dossier.reserves.message}`);
      } else {
        lines.push(
          `- Slices: ${dossier.reserves.sliceCount ?? 0} · custodyModel=${dossier.reserves.custodyModel ?? "unset"} · collateralQuality=${dossier.reserves.collateralQuality ?? "unset"}`,
          `- Live adapter: ${dossier.reserves.liveAdapter ?? "none"}${dossier.reserves.liveSuspended ? " (SUSPENDED)" : ""}`,
        );
        for (const slice of (dossier.reserves.slices ?? []).slice(0, 6)) {
          lines.push(`  - ${slice.pct}% ${slice.name}${slice.risk ? ` [${slice.risk}]` : ""}${slice.coinId ? ` -> ${slice.coinId}` : ""}`);
        }
        if ((dossier.reserves.sliceCount ?? 0) > 6) {
          lines.push(`  - ... +${(dossier.reserves.sliceCount ?? 0) - 6} more slices`);
        }
      }
      break;
    }
    case "compliance": {
      lines.push(`## Compliance (${dossier.compliance.path})`);
      if (dossier.compliance.status !== "ok") {
        lines.push(`- ${dossier.compliance.message}`);
      } else {
        const keys = Object.keys(dossier.compliance.data ?? {}).filter((k) => k !== "id");
        lines.push(`- Fields: ${keys.join(", ") || "none"}`);
        for (const key of keys) {
          const val = dossier.compliance.data?.[key];
          const text = JSON.stringify(val);
          lines.push(`  - ${key}: ${text.length > 220 ? `${text.slice(0, 217)}...` : text}`);
        }
      }
      break;
    }
    case "mint": {
      lines.push(`## Mint Authority (${dossier.mint.path})`);
      if (dossier.mint.status !== "ok") {
        lines.push(`- ${dossier.mint.message}`);
      } else {
        const s = dossier.mint.summary!;
        if (dossier.editablePaths.mintProofs) lines.push(`- Proofs: ${dossier.editablePaths.mintProofs}`);
        lines.push(
          `- posture=${String(s.authorityPosture ?? "unset")} · mintPath=${String(s.mintPath ?? "unset")} · confidence=${String(s.confidence ?? "unset")} · reviewedAt=${String(s.reviewedAt ?? "unset")}`,
          `- controls=${String(s.controlsCount)} · executionCertificates=${String(s.executionCertificatesCount)} · authorityGraph=${s.authorityGraph ? JSON.stringify(s.authorityGraph) : "none"}`,
        );
        if (typeof s.headline === "string") lines.push(`- Headline: ${s.headline}`);
        if (dossier.mint.expandedProofs) {
          lines.push(`- Expanded proofs: ${JSON.stringify(dossier.mint.expandedProofs, null, 2)}`);
        }
      }
      break;
    }
    case "risk": {
      lines.push(`## Risk Review (${dossier.risk.path})`);
      if (dossier.risk.status !== "ok") {
        lines.push(`- ${dossier.risk.message}`);
      } else {
        for (const [key, val] of Object.entries(dossier.risk.summary ?? {})) {
          const text = JSON.stringify(val);
          lines.push(`- ${key}: ${text.length > 200 ? `${text.slice(0, 197)}...` : text}`);
        }
      }
      break;
    }
    case "v9": {
      lines.push("## Safety Score V9 Evidence");
      for (const shard of dossier.v9.shards) {
        const retiredPart = shard.retiredNegativeReviewsCount > 0 ? `, retiredNegReviews=${shard.retiredNegativeReviewsCount}` : "";
        let statusText = shard.shardMessage;
        if (shard.shardStatus === "ok") {
          if (shard.family === "transfer-review-overlays") statusText = `reviews=${shard.reviewsCount}`;
          else if (shard.family === "reserve-bound-facts") statusText = `facts=${shard.factsCount}`;
          else statusText = `entries=${shard.entriesCount}, incidents=${shard.incidentsCount}, negReviews=${shard.negativeReviewsCount}${retiredPart}, overlays=${shard.overlaysCount}`;
        }
        lines.push(`- ${shard.family} (${shard.shardPath}): ${statusText}`);
        if (shard.globalStatus !== "ok" && shard.globalMessage) {
          lines.push(`  - Global shard (${shard.globalPath}): ${shard.globalMessage}`);
        }
        if (shard.sampleIds.length > 0) lines.push(`  - IDs: ${shard.sampleIds.join(", ")}`);
        if (shard.providerReviews.length > 0) {
          lines.push(`  - Provider reviews (${shard.globalPath}): ${shard.providerReviews.map((r) => `${r.reviewId}${r.retired ? " [retired]" : ""} (${r.matchedRoutes} routes)`).join("; ")}`);
        }
        const obs = shard.resolvedGlobalObservations;
        if (obs.sourceObservations > 0 || obs.searchedSurfaceObservations > 0 || obs.unresolvedSourceIds.length > 0 || obs.unresolvedSurfaceIds.length > 0) {
          lines.push(
            `  - Global observations (${shard.globalPath}): resolved sources=${obs.sourceObservations}, surfaces=${obs.searchedSurfaceObservations}`
            + (obs.unresolvedSourceIds.length || obs.unresolvedSurfaceIds.length
              ? ` · UNRESOLVED sources=${obs.unresolvedSourceIds.length}, surfaces=${obs.unresolvedSurfaceIds.length}`
              : ""),
          );
        }
      }
      for (const m of dossier.v9.monoliths) {
        if (m.status !== "ok") {
          lines.push(`- ${m.name} (${m.path}): ${m.message}`);
        } else if (m.count > 0) {
          lines.push(`- ${m.name} (${m.path}): ${m.count} match(es) [${m.sample.join(", ")}]`);
        } else {
          lines.push(`- ${m.name} (${m.path}): no record for ${dossier.id}`);
        }
      }
      break;
    }
    case "supply": {
      lines.push(`## Supply Plan (${dossier.supply.path})`);
      if (dossier.supply.status !== "ok") {
        lines.push(`- ${dossier.supply.message}`);
      } else {
        if (dossier.supply.plan) {
          const text = JSON.stringify(dossier.supply.plan);
          lines.push(`- Reviewed plan: ${text.length > 600 ? `${text.slice(0, 597)}...` : text}`);
        }
        if (dossier.supply.perimeterChanges?.length) {
          lines.push(`- Perimeter changes: ${dossier.supply.perimeterChanges.length}`);
        }
      }
      break;
    }
    case "shock": {
      lines.push(`## Shock Measurements (${dossier.shock.dirPath})`);
      if (dossier.shock.status !== "ok") {
        lines.push(`- ${dossier.shock.message}`);
      } else {
        lines.push(`- Captures: ${dossier.shock.fileCount} · latest=${dossier.shock.latestFile}`);
        if (dossier.shock.latestSummary) {
          lines.push(`- Summary: ${JSON.stringify(dossier.shock.latestSummary)}`);
        }
      }
      if (dossier.shock.targetStatus === "error" && dossier.shock.targetMessage) {
        lines.push(`- Target config: ${dossier.shock.targetMessage}`);
      } else if (dossier.shock.targetEntry) {
        lines.push(`- Target config: ${JSON.stringify(dossier.shock.targetEntry)}`);
      }
      break;
    }
    case "entity": {
      lines.push("## Entities, Annotations & Summaries");
      lines.push(
        `- Entities (${dossier.entity.entitiesPath}): ${dossier.entity.entitiesStatus !== "ok" ? dossier.entity.entitiesMessage! : dossier.entity.matchedEntities.length > 0 ? dossier.entity.matchedEntities.map((e) => `${e.id}${e.displayName ? ` (${e.displayName})` : ""}`).join(", ") : `no record matched for ${dossier.id}`}`,
      );
      lines.push(
        `- Annotations (${dossier.entity.annotations.path}): ${dossier.entity.annotations.status === "ok" ? `${dossier.entity.annotations.count} item(s)${dossier.entity.annotations.latestDates.length ? ` [${dossier.entity.annotations.latestDates.join(", ")}]` : ""}` : dossier.entity.annotations.message!}`,
      );
      lines.push(
        `- AI summary (${dossier.entity.aiSummary.path}): ${dossier.entity.aiSummary.status === "ok" ? `"${dossier.entity.aiSummary.title ?? ""}" (${dossier.entity.aiSummary.textChars ?? 0} chars)` : dossier.entity.aiSummary.message!}`,
      );
      lines.push(
        `- Listing decision (${dossier.entity.listingDecision.path}): ${dossier.entity.listingDecision.status === "ok" ? JSON.stringify(dossier.entity.listingDecision.entry) : dossier.entity.listingDecision.message!}`,
      );
      break;
    }
    case "ledger": {
      lines.push(`## Reviewed Missing-Data Ledger (${dossier.ledger.dirPath})`);
      if (dossier.ledger.status !== "ok") {
        lines.push(`- ${dossier.ledger.message}`);
      } else if (dossier.ledger.totalMatches === 0) {
        lines.push(`- no record for ${dossier.id} in ${dossier.ledger.dirPath}`);
      } else {
        lines.push(`- Matches: ${dossier.ledger.totalMatches} (${Object.entries(dossier.ledger.byDecision).map(([k, v]) => `${k}=${v}`).join(", ")})`);
        for (const entry of dossier.ledger.entries) {
          lines.push(`  - [${entry.decision}] ${entry.claimGroupId}${entry.reviewedAt ? ` (${entry.reviewedAt})` : ""}`);
        }
      }
      break;
    }
  }
  return lines;
}

export function formatCoinDossier(dossier: CoinDossier, section?: CoinSection): string {
  const lines = [`# Coin Dossier: ${dossier.id}`, ""];
  const targetSections = section ? [section] : COIN_SECTIONS;
  for (const sec of targetSections) {
    lines.push(...formatCoinSectionLines(dossier, sec), "");
  }
  return clampUtf8Output(lines.join("\n").trimEnd() + "\n");
}

export function formatCoinDiff(diff: CoinSemanticDiff): string {
  const lines = [
    `# Semantic Diff: ${diff.id} (${diff.baseRef}..${diff.headRef})`,
    "",
  ];
  if (diff.readErrors.length > 0) {
    lines.push("## Read Errors", ...diff.readErrors.map((err) => `- ${err}`), "");
  }
  if (diff.findings.length === 0) {
    lines.push(
      diff.readErrors.length > 0
        ? "Comparison incomplete due to read errors above."
        : "No semantic differences detected.",
    );
  } else {
    const byGroup = new Map<string, typeof diff.findings>();
    for (const f of diff.findings) {
      const list = byGroup.get(f.group) ?? [];
      list.push(f);
      byGroup.set(f.group, list);
    }
    for (const [group, items] of byGroup.entries()) {
      lines.push(`## ${group}`);
      for (const item of items) {
        lines.push(`- [${item.path}] ${item.summary}`);
      }
      lines.push("");
    }
  }
  return clampUtf8Output(lines.join("\n").trimEnd() + "\n");
}

export function formatDocQuery(result: DocQueryResult, tocOnly: boolean): string {
  if (result.section && !tocOnly) {
    const header = [
      `# ${result.path}#${result.section.anchor}`,
      `Breadcrumb: ${result.section.breadcrumbs.join(" > ")}`,
      `Lines: L${result.section.startLine}-L${result.section.endLine} (${result.section.bytes} B)`,
      "",
      result.section.content,
    ].join("\n");
    return clampUtf8Output(header + "\n", DEFAULT_MAX_OUTPUT_BYTES, "use --json or query a narrower sub-heading anchor");
  }

  const lines = [
    `# TOC: ${result.path} (${result.totalBytes} B, ${result.totalLines} lines, ${result.toc.length} headings)`,
    "",
  ];
  for (const entry of result.toc) {
    const indent = "  ".repeat(Math.max(0, entry.level - 1));
    lines.push(`${indent}- #${entry.anchor} — ${entry.heading} (L${entry.startLine}-L${entry.endLine}, ${entry.bytes} B)`);
  }
  if (!tocOnly) {
    lines.push("", `Hint: query a section with \`npm run agent:query -- doc ${result.path}#<anchor>\`.`);
  }
  return clampUtf8Output(lines.join("\n") + "\n", tocOnly ? DEFAULT_MAX_OUTPUT_BYTES : DEFAULT_MAX_OUTPUT_BYTES, "use --json for full TOC");
}

export function formatMethodologyQuery(result: MethodologyQueryResult): string {
  const lines = [
    `# Methodology Lane: ${result.lane.key} (${result.lane.displayTitle})`,
    `- Current version: ${result.currentVersion ?? "unavailable"}`,
    `- Anchor: ${result.lane.methodologyAnchor} · Docs: ${result.lane.documents.map((d) => d.doc).join(", ")}`,
    `- Changelog dir: ${result.lane.changelogDirectory} (${result.shards.length} shard(s); selected=${result.selectedShard ?? "none"})`,
    `- Policy sources: ${result.lane.sources.join(", ")}`,
    `- Sync command: ${result.lane.syncCommand}`,
    "",
  ];
  if (result.readError) {
    lines.push(`Read error: ${result.readError}`);
  } else if (result.versionNotFound && result.requestedVersion) {
    lines.push(`no record for version ${result.requestedVersion} in ${result.lane.changelogDirectory}.`);
  } else if (result.entries.length === 0) {
    lines.push("No changelog entries found in selected shard.");
  } else {
    lines.push("## Changelog Entries");
    for (const entry of result.entries) {
      lines.push(`- v${entry.version}${entry.date ? ` (${entry.date})` : ""}: ${entry.title ?? "(untitled)"} [impacts=${entry.impactCount}, movers=${entry.moverCount}]`);
      if (entry.summary) {
        const trimmed = entry.summary.length > 240 ? `${entry.summary.slice(0, 237)}...` : entry.summary;
        lines.push(`  ${trimmed}`);
      }
    }
  }
  return clampUtf8Output(lines.join("\n") + "\n");
}

export function formatDepegQuery(result: DepegQueryResult): string {
  const lines = [
    `# Depeg Ledger Query (${result.dataDir})`,
    `- Capture: ${result.capture.captureId.slice(0, 23)}… · observedAt=${result.capture.observedAtISO} · methodology=${result.capture.methodologyVersionLabel} · totalEvents=${result.capture.eventCount}`,
    `- Shards scanned: ${result.shardsScanned.length} · Matched: ${result.totalMatched} (showing ${result.rows.length})`,
    "",
  ];
  if (result.rows.length === 0) {
    lines.push("No matching depeg events.");
  } else {
    for (const row of result.rows) {
      const start = typeof row.startedAt === "string" ? row.startedAt.slice(0, 10) : "?";
      const end = typeof row.endedAt === "string" ? row.endedAt.slice(0, 10) : "ongoing";
      lines.push(
        `- #${String(row.id)} ${String(row.stablecoinId)} (${String(row.symbol)}) ${start}..${end} dir=${String(row.direction)} peak=${String(row.peakDeviationBps)}bps price=${String(row.peakPrice)} src=${String(row.source)}`,
      );
    }
  }
  return clampUtf8Output(lines.join("\n") + "\n");
}

export function formatAdapterQuery(result: AdapterQueryResult): string {
  const lines = [
    `# Reserve Adapter: ${result.key}`,
    `- Status: ${result.descriptor.status}${result.descriptor.rationale ? ` — ${result.descriptor.rationale}` : ""}`,
    `- Declaration: ${result.declarationPath}`,
    `- Worker fetcher: ${result.fetcherPath ? `${result.fetcherPath}#${result.fetcherExport}` : "not mapped in worker/src/cron/reserve-adapters/index.ts"}`,
    `- Model: sourceModel=${result.descriptor.sourceModel} · evidenceClass=${result.descriptor.evidenceClass} · sharedSourceMode=${result.descriptor.sharedSourceMode}`,
    `- Inputs: ${result.descriptor.primaryInputKinds.join(", ") || "none"} · Semantics: ${result.descriptor.allowedSemantics.join(", ")} · Versions: ${result.descriptor.allowedVersions.join(", ")}`,
    `- Redemption telemetry: ${JSON.stringify(result.descriptor.redemptionTelemetry)}`,
    `- Bound coins (${result.boundCoins.length}): ${result.boundCoins.length > 0 ? result.boundCoins.map((c) => `${c.id}${c.suspended ? " [suspended]" : ""}`).join(", ") : "none"}`,
    `- Tests (${result.testFiles.length}): ${result.testFiles.join(", ") || "none"}`,
  ];
  if (result.assuranceProfiles.length > 0) {
    lines.push("- Independent assurance profiles:");
    for (const prof of result.assuranceProfiles) {
      lines.push(`  - ${prof.path}: product=${prof.product ?? "?"} reportDate=${prof.reportDate ?? "?"} attestor=${prof.attestor ?? "?"} conclusion=${prof.conclusion ?? "?"}`);
    }
  }
  return clampUtf8Output(lines.join("\n") + "\n");
}

export interface AgentQueryIo {
  rootDir?: string;
  stdout?: { write(chunk: string): unknown };
}

export async function runAgentQuery(
  argv: readonly string[] = process.argv.slice(2),
  io: AgentQueryIo = {},
): Promise<number> {
  const stdout = io.stdout ?? process.stdout;
  const rootDir = io.rootDir ?? process.cwd();

  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") {
    stdout.write(`${USAGE}\n`);
    return 0;
  }

  const [subcommand, ...rest] = argv;
  switch (subcommand) {
    case "coin": {
      const { values, positionals } = parseStrictCliArgs(rest, {
        allowPositionals: true,
        options: {
          section: { type: "string" },
          "expand-proofs": { type: "boolean" },
          diff: { type: "string" },
          json: { type: "boolean" },
        },
      });
      if (writeCliHelpIfRequested(values, USAGE, stdout)) return 0;
      const coinId = positionals[0];
      if (!coinId || positionals.length > 1) {
        throw new CliUsageError("Usage: agent:query coin <id> [--section ...] [--expand-proofs] [--diff <base>..<head>] [--json]");
      }
      if (typeof values.diff === "string") {
        const diff = diffCoinSemantic(coinId, values.diff, rootDir);
        stdout.write(values.json === true ? `${JSON.stringify(diff, null, 2)}\n` : formatCoinDiff(diff));
        return diff.readErrors.length > 0 ? 1 : 0;
      }
      let section: CoinSection | undefined;
      if (typeof values.section === "string") {
        if (!COIN_SECTIONS.includes(values.section as CoinSection)) {
          throw new CliUsageError(`Invalid --section "${values.section}". Allowed: ${COIN_SECTIONS.join(", ")}`);
        }
        section = values.section as CoinSection;
      }
      const dossier = await queryCoinDossier(coinId, {
        expandProofs: values["expand-proofs"] === true,
        rootDir,
        section,
      });
      if (values.json === true) {
        const payload = section ? { id: dossier.id, section, editablePaths: dossier.editablePaths, data: dossier[section] } : dossier;
        stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
      } else {
        stdout.write(formatCoinDossier(dossier, section));
      }
      return 0;
    }

    case "doc": {
      const { values, positionals } = parseStrictCliArgs(rest, {
        allowPositionals: true,
        options: {
          toc: { type: "boolean" },
          json: { type: "boolean" },
        },
      });
      if (writeCliHelpIfRequested(values, USAGE, stdout)) return 0;
      const target = positionals[0];
      if (!target || positionals.length > 1) {
        throw new CliUsageError("Usage: agent:query doc <path>[#<anchor>] [--toc] [--json]");
      }
      const result = queryDocSection(target, { rootDir, tocOnly: values.toc === true });
      stdout.write(values.json === true ? `${JSON.stringify(result, null, 2)}\n` : formatDocQuery(result, values.toc === true));
      return 0;
    }

    case "methodology": {
      const { values, positionals } = parseStrictCliArgs(rest, {
        allowPositionals: true,
        options: {
          version: { type: "string" },
          json: { type: "boolean" },
        },
      });
      if (writeCliHelpIfRequested(values, USAGE, stdout)) return 0;
      const lane = positionals[0];
      if (!lane || positionals.length > 1) {
        throw new CliUsageError("Usage: agent:query methodology <lane> [--version <v>] [--json]");
      }
      const result = queryMethodologyLane(lane, {
        rootDir,
        version: typeof values.version === "string" ? values.version : undefined,
      });
      stdout.write(values.json === true ? `${JSON.stringify(result, null, 2)}\n` : formatMethodologyQuery(result));
      return 0;
    }

    case "depeg": {
      const { values, positionals } = parseStrictCliArgs(rest, {
        options: {
          coin: { type: "string" },
          event: { type: "string" },
          from: { type: "string" },
          to: { type: "string" },
          limit: { type: "string" },
          json: { type: "boolean" },
        },
      });
      if (writeCliHelpIfRequested(values, USAGE, stdout)) return 0;
      if (positionals.length > 0) {
        throw new CliUsageError(`Unexpected positional argument(s): ${positionals.join(", ")}`);
      }
      let limit = 25;
      if (typeof values.limit === "string") {
        const parsed = Number.parseInt(values.limit, 10);
        if (!Number.isFinite(parsed) || parsed < 1) {
          throw new CliUsageError(`Invalid --limit value: ${values.limit}`);
        }
        limit = parsed;
      }
      const result = queryDepegEvents({
        coin: typeof values.coin === "string" ? values.coin : undefined,
        event: typeof values.event === "string" ? values.event : undefined,
        from: typeof values.from === "string" ? values.from : undefined,
        to: typeof values.to === "string" ? values.to : undefined,
        limit,
        rootDir,
      });
      stdout.write(values.json === true ? `${JSON.stringify(result, null, 2)}\n` : formatDepegQuery(result));
      return 0;
    }

    case "adapter": {
      const { values, positionals } = parseStrictCliArgs(rest, {
        allowPositionals: true,
        options: {
          json: { type: "boolean" },
        },
      });
      if (writeCliHelpIfRequested(values, USAGE, stdout)) return 0;
      const key = positionals[0];
      if (!key || positionals.length > 1) {
        throw new CliUsageError("Usage: agent:query adapter <key> [--json]");
      }
      const result = await queryReserveAdapter(key, { rootDir });
      stdout.write(values.json === true ? `${JSON.stringify(result, null, 2)}\n` : formatAdapterQuery(result));
      return 0;
    }

    default:
      throw new CliUsageError(`Unknown subcommand "${subcommand}". Expected one of: coin, doc, methodology, depeg, adapter.`);
  }
}

runDirectCli(import.meta.url, async () => {
  process.exitCode = await runAgentQuery();
}, { label: "agent:query", usage: USAGE });
