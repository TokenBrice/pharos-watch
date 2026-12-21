import type { ReactNode } from "react";
import styles from "./cemetery-below-fold.module.css";

export interface CemeterySectionHeaderProps {
  /** Id of the heading element, for the section's `aria-labelledby`. */
  id?: string;
  kicker: string;
  title: string;
  meta?: ReactNode;
}

/** Signpost-plate kicker, Newsreader title and meta line shared by every below-fold cemetery section. */
export function CemeterySectionHeader({ id, kicker, title, meta }: CemeterySectionHeaderProps) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-3">
      <div className="min-w-0 max-w-3xl space-y-1.5">
        <p className={styles.kicker}>{kicker}</p>
        <h2 id={id} className={styles.sectionTitle}>
          {title}
        </h2>
        {meta ? <p className="pharos-meta">{meta}</p> : null}
      </div>
    </div>
  );
}
