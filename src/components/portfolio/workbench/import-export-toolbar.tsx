"use client";

import { useRef, useState } from "react";
import { Download, FileSpreadsheet, Printer, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { formatUsd } from "@/lib/portfolio-workbench/format";
import type { PortfolioHolding } from "@/lib/portfolio-codec";
import {
  downloadPortfolioRiskPack,
  parsePortfolioImportText,
  resolvePortfolioImportLines,
  type PortfolioRiskPackInput,
  type ResolvedImportItem,
} from "@/lib/portfolio-workbench/import-export";

export function ImportExportToolbar({
  hasHoldings,
  riskPackInput,
  onMergeHoldings,
}: {
  hasHoldings: boolean;
  riskPackInput: PortfolioRiskPackInput;
  onMergeHoldings: (items: readonly PortfolioHolding[]) => Promise<number>;
}) {
  const [importOpen, setImportOpen] = useState(false);
  const [rawText, setRawText] = useState("");
  const resolution = useRef(0);
  const [merging, setMerging] = useState(false);
  const [resolving, setResolving] = useState(false);
  const [resolved, setResolved] = useState<ResolvedImportItem[] | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const handleResolve = async () => {
    const request = ++resolution.current;
    setResolved(null);
    const parsed = parsePortfolioImportText(rawText);
    if (parsed.length === 0) {
      setResolved([]);
      setStatusMessage("Paste at least one line in the format ticker/id/chain:address,amountUsd.");
      return;
    }
    setResolving(true);
    setStatusMessage(null);
    try {
      const items = await resolvePortfolioImportLines(parsed);
      if (request !== resolution.current) return;
      setResolved(items);
      const matched = items.filter((item) => item.status === "matched").length;
      setStatusMessage(
        `Resolved ${matched} of ${items.length} ${items.length === 1 ? "line" : "lines"}. Review below before merging.`,
      );
    } catch {
      if (request === resolution.current) setStatusMessage("Could not resolve these lines. Try again.");
    } finally {
      if (request === resolution.current) setResolving(false);
    }
  };

  const handleMerge = async () => {
    if (!resolved || merging || resolving) return;
    const matchedHoldings = resolved
      .filter(
        (item): item is ResolvedImportItem & { coinId: string; amountUsd: number } =>
          item.status === "matched" &&
          item.coinId !== null &&
          item.amountUsd !== null &&
          item.amountUsd >= 0,
      )
      .map((item) => ({ coinId: item.coinId, amount: item.amountUsd }));
    if (matchedHoldings.length === 0) return;

    setMerging(true);
    setStatusMessage(null);
    try {
      const mergedCount = await onMergeHoldings(matchedHoldings);
      if (mergedCount === 0) {
        setStatusMessage("No changes were saved. Review the amounts and try again.");
        return;
      }
      setStatusMessage(`Merged ${mergedCount} ${mergedCount === 1 ? "holding" : "holdings"} into your portfolio.`);
      setResolved(null);
      setRawText("");
      setImportOpen(false);
    } catch {
      setStatusMessage("Could not save the import. Try again.");
    } finally {
      setMerging(false);
    }
  };

  const matchedCount = resolved?.filter((item) => item.status === "matched").length ?? 0;

  return (
    <div className="pharos-no-print space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => setImportOpen((open) => !open)}
          aria-expanded={importOpen}
          className="pharos-focus-ring min-h-11 gap-1.5 sm:min-h-8"
        >
          <Upload className="h-3.5 w-3.5" aria-hidden="true" />
          Import CSV / Contracts
        </Button>

        {hasHoldings ? (
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => downloadPortfolioRiskPack("csv", riskPackInput)}
              className="pharos-focus-ring min-h-11 gap-1.5 sm:min-h-8"
            >
              <FileSpreadsheet className="h-3.5 w-3.5" aria-hidden="true" />
              Export Risk Pack (CSV)
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => downloadPortfolioRiskPack("json", riskPackInput)}
              className="pharos-focus-ring min-h-11 gap-1.5 sm:min-h-8"
            >
              <Download className="h-3.5 w-3.5" aria-hidden="true" />
              Export Risk Pack (JSON)
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => window.print()}
              className="pharos-focus-ring min-h-11 gap-1.5 sm:min-h-8"
            >
              <Printer className="h-3.5 w-3.5" aria-hidden="true" />
              Print Risk Tear-Sheet
            </Button>
          </>
        ) : null}

        {statusMessage && !importOpen ? (
          <span role="status" aria-live="polite" className="text-xs text-muted-foreground">
            {statusMessage}
          </span>
        ) : null}
      </div>

      {importOpen ? (
        <Card className="pharos-card-shell">
          <CardContent className="space-y-3 pt-4">
            <div className="space-y-1">
              <p className="pharos-label">Import CSV, tickers, or contract addresses</p>
              <p className="text-xs text-muted-foreground">
                Paste one holding per line as <code className="pharos-numeric">symbol,amountUsd</code>,{" "}
                <code className="pharos-numeric">coin-id,amountUsd</code>, or{" "}
                <code className="pharos-numeric">chain:0xAddress,amountUsd</code>. Contract addresses resolve via{" "}
                <code className="pharos-numeric">/api/resolve</code>.
              </p>
            </div>

            <textarea
              rows={4}
              value={rawText}
              disabled={merging}
              onChange={(event) => {
                resolution.current++;
                setRawText(event.target.value);
                setResolving(false);
                setResolved(null);
                setStatusMessage(null);
              }}
              placeholder={"USDC,500000\nethereum:0xdac17f958d2ee523a2206206994597c13d831ec7,250000\nusde-ethena,100000"}
              aria-label="Paste CSV or contract address list to import"
              className="pharos-numeric pharos-focus-ring w-full rounded-lg border border-border bg-background p-2.5 text-xs text-foreground placeholder:text-muted-foreground"
            />

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                disabled={merging || resolving || rawText.trim().length === 0}
                onClick={() => {
                  void handleResolve();
                }}
                className="pharos-focus-ring min-h-11 sm:min-h-8"
              >
                {resolving ? "Resolving…" : "Resolve lines"}
              </Button>
              {matchedCount > 0 ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={merging || resolving}
                  onClick={() => {
                    void handleMerge();
                  }}
                  className="pharos-focus-ring min-h-11 sm:min-h-8"
                >
                  Merge {matchedCount} matched {matchedCount === 1 ? "holding" : "holdings"}
                </Button>
              ) : null}
              {statusMessage ? (
                <span role="status" aria-live="polite" className="text-xs text-muted-foreground">
                  {statusMessage}
                </span>
              ) : null}
            </div>

            {resolved && resolved.length > 0 ? (
              <ul className="divide-y divide-border/50 rounded-lg border border-border/60 bg-background/60 px-3 py-1 text-xs">
                {resolved.map((item) => (
                  <li key={`${item.lineNumber}:${item.rawInput}`} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                    <div className="min-w-0">
                      <span className="pharos-numeric font-medium text-foreground">{item.identifier}</span>
                      {item.status === "matched" ? (
                        <span className="ml-2 text-state-positive">
                          → {item.symbol} ({item.coinId})
                        </span>
                      ) : (
                        <span className="ml-2 text-state-danger">{item.reason}</span>
                      )}
                    </div>
                    <span className="pharos-numeric text-muted-foreground">
                      {item.amountUsd === null ? "Invalid" : item.amountUsd > 0 ? formatUsd(item.amountUsd) : "$0"}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
          </CardContent>
        </Card>
      ) : null}
    </div>
  );
}
