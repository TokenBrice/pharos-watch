"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Check, ClipboardCopy, Download, FileJson } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { CsvColumn } from "@/lib/exports/csv";
import { downloadCsvWithPreamble } from "@/lib/exports/csv";
import { downloadNdjsonWithPreamble } from "@/lib/exports/ndjson";
import { copyMarkdownWithPreamble } from "@/lib/exports/markdown";
import type { ExportPreamble } from "@/lib/exports/preamble";

type Status = "idle" | "copied" | "error";

export type TableExportFormat = "csv" | "ndjson" | "markdown";

export interface TableExportMenuProps<T> {
  data: T[];
  /** Column descriptors. Each provides a header and an accessor. */
  columns: CsvColumn<T>[];
  /** Short stem for the downloaded filename (date is appended automatically). */
  filename: string;
  /** ISO timestamp for the source data generation represented by this export. */
  asOfISO: string;
  /** Short endpoint label written into the preamble, e.g. "stablecoins". */
  endpoint: string;
  /** Methodology label written into the preamble, e.g. "safety-score v7.25". */
  methodologyLabel: string;
  /** Participating producer clocks; null means the source generation is unknown. */
  sourceGenerations?: ExportPreamble["sourceGenerations"];
  /** Optional trigger label override; defaults to "Export". */
  triggerLabel?: string;
  triggerClassName?: string;
  /** Disable export actions while backing rows are still resolving. */
  disabled?: boolean;
  /** Optional callback fired when the export dropdown opens or closes. */
  onOpenChange?: (open: boolean) => void;
  /** Optional callback fired after an export action runs. */
  onExportComplete?: (format: TableExportFormat) => void;
}

function buildPreamble(
  endpoint: string,
  methodologyLabel: string,
  asOfISO: string,
  sourceGenerations?: ExportPreamble["sourceGenerations"],
): ExportPreamble {
  return {
    endpoint,
    asOfISO,
    sourceUrl: typeof window === "undefined" ? "" : window.location.href,
    methodologyLabel,
    ...(sourceGenerations ? { sourceGenerations } : {}),
  };
}

export function TableExportMenu<T>({
  data,
  columns,
  filename,
  asOfISO,
  endpoint,
  methodologyLabel,
  sourceGenerations,
  triggerLabel = "Export",
  triggerClassName,
  disabled = false,
  onOpenChange,
  onExportComplete,
}: TableExportMenuProps<T>): React.ReactElement {
  const [status, setStatus] = useState<Status>("idle");
  const resetTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(resetTimer.current);
    };
  }, []);

  const resetStatusAfterDelay = useCallback(() => {
    clearTimeout(resetTimer.current);
    resetTimer.current = setTimeout(() => setStatus("idle"), 2000);
  }, []);

  const handleCsv = useCallback(() => {
    if (disabled) return;
    downloadCsvWithPreamble(
      data,
      columns,
      filename,
      buildPreamble(endpoint, methodologyLabel, asOfISO, sourceGenerations),
    );
    onExportComplete?.("csv");
  }, [asOfISO, columns, data, disabled, endpoint, filename, methodologyLabel, onExportComplete, sourceGenerations]);

  const handleNdjson = useCallback(() => {
    if (disabled) return;
    downloadNdjsonWithPreamble(
      data,
      columns,
      filename,
      buildPreamble(endpoint, methodologyLabel, asOfISO, sourceGenerations),
    );
    onExportComplete?.("ndjson");
  }, [asOfISO, columns, data, disabled, endpoint, filename, methodologyLabel, onExportComplete, sourceGenerations]);

  const handleMarkdown = useCallback(async () => {
    if (disabled) return;
    const ok = await copyMarkdownWithPreamble(
      data,
      columns,
      buildPreamble(endpoint, methodologyLabel, asOfISO, sourceGenerations),
    );
    if (!mounted.current) return;
    setStatus(ok ? "copied" : "error");
    if (ok) onExportComplete?.("markdown");
    resetStatusAfterDelay();
  }, [asOfISO, columns, data, disabled, endpoint, methodologyLabel, onExportComplete, resetStatusAfterDelay, sourceGenerations]);

  const triggerText =
    status === "copied" ? "Copied!" : status === "error" ? "Copy failed" : triggerLabel;
  const TriggerIcon = status === "copied" ? Check : Download;

  return (
    <DropdownMenu onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <Button
          variant="outline"
          size="sm"
          className={cn("min-h-11 rounded-md sm:min-h-8", triggerClassName)}
          disabled={disabled}
          aria-label="Export table as CSV, NDJSON, or Markdown"
        >
          <TriggerIcon className="h-3.5 w-3.5" aria-hidden="true" />
          <span>{triggerText}</span>
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={handleCsv}>
          <Download />
          Download CSV
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={handleNdjson}>
          <FileJson />
          Download NDJSON
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={handleMarkdown}>
          <ClipboardCopy />
          Copy as Markdown
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
