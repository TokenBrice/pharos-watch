import Link from "next/link";
import { formatUtcDayLabel } from "@shared/lib/format";
import type { CaseStudy } from "@shared/types/editorial-content";
import { caseStudyDateModified } from "./case-study-json-ld";
import { estimateCaseStudyReadingMinutes } from "./case-study-reading-time";
import { CaseStudyShare } from "./case-study-share";

export function LearnEditorByline() {
  return (
    <>
      Edited by <Link href="/about/#team" className="pharos-prose-link">TokenBrice</Link>
      {" for Pharos · "}
      <Link href="/about/#editorial-ai-policy" className="pharos-prose-link">Editorial AI policy</Link>
    </>
  );
}

export function CaseStudyArticleMeta({ study }: { study: CaseStudy }) {
  const minutes = estimateCaseStudyReadingMinutes(study);
  const modified = new Date(caseStudyDateModified(study)).toISOString().slice(0, 10);
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-y border-border/50 py-3">
      <p className="pharos-meta">
        <LearnEditorByline />
        {" · Published "}
        <time dateTime={study.datePublished}>
          <span className="pharos-numeric text-foreground/85">
            {formatUtcDayLabel(new Date(study.datePublished))}
          </span>
        </time>
        {modified > study.datePublished.slice(0, 10) ? (
          <> · Page updated <time dateTime={modified}>{formatUtcDayLabel(new Date(modified))}</time></>
        ) : null}
        {" · "}
        <span className="pharos-numeric text-foreground/85">~{minutes}</span> min read
      </p>
      <CaseStudyShare />
    </div>
  );
}
