"use client";

import { DisclosurePanel } from "@/components/disclosure-panel";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import { SITE_NAME } from "@/lib/site-identity";
import { SITE_ORIGIN } from "@shared/lib/runtime-origins";

interface CiteThisPageProps {
  title: string;
  path: string;
  date?: string;
  dateLabel: "Safety Score edition" | "Archive snapshot" | "Frozen" | "Updated" | "Published";
  methodologyVersion?: string;
  urn: string;
}

const TEX_ESCAPES: Record<string, string> = {
  "\\": "\\textbackslash{}",
  "~": "\\textasciitilde{}",
  "^": "\\textasciicircum{}",
};

function CitationCopy({ label, text }: { label: string; text: string }) {
  const { copied, copy } = useCopyToClipboard();
  return (
    <button
      type="button"
      className="pharos-focus-ring min-h-11 rounded-sm px-2 underline underline-offset-2 hover:text-foreground sm:min-h-8"
      onClick={() => void copy(text)}
    >
      {copied ? "Copied" : "Copy"} {label}
    </button>
  );
}

export function CiteThisPage({ title, path, date, dateLabel, methodologyVersion, urn }: CiteThisPageProps) {
  const url = SITE_ORIGIN + path;
  const day = date?.slice(0, 10);
  const year = day?.slice(0, 4);
  const key = `pharos-${path.slice(1, -1).replaceAll("/", "-")}${year ? `-${year}` : ""}`;
  const note = [
    day && `${dateLabel} ${day}`,
    methodologyVersion && `Safety Score methodology ${methodologyVersion}`,
    urn,
  ].filter(Boolean).join(". ");
  const citation = `${SITE_NAME}. "${title}". ${note}. ${url}`;
  const bibtexTitle = title.replace(/[#$%&_{}\\~^]/g, (character) => TEX_ESCAPES[character] ?? "\\" + character);
  const bibtex = [
    `@misc{${key},`,
    `  title = {{${bibtexTitle}}},`,
    `  author = {{${SITE_NAME}}},`,
    ...(year ? [`  year = {${year}},`] : []),
    `  url = {${url}},`,
    `  note = {${note}}`,
    "}",
  ].join("\n");

  return (
    <DisclosurePanel
      variant="plain"
      className="mt-3 text-sm text-muted-foreground"
      summary="Cite this page"
      summaryClassName="py-2 text-sm font-medium text-muted-foreground"
      contentClassName="mt-0"
    >
      <p className="break-words">{citation}</p>
      <CitationCopy label="plain text" text={citation} />
      <pre className="whitespace-pre-wrap break-words text-xs"><code>{bibtex}</code></pre>
      <CitationCopy label="BibTeX" text={bibtex} />
      <div>
        <code className="break-words text-xs">{urn}</code>{" "}
        <CitationCopy label="URN" text={urn} />
      </div>
    </DisclosurePanel>
  );
}
