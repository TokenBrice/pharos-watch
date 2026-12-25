import { SAFETY_SCORE_PILLAR_WEIGHTS } from "@shared/lib/safety-score-display-scale";

const PILLARS: ReadonlyArray<{
  key: "backing" | "exit" | "control";
  label: string;
  weight: number;
  question: string;
  description: string;
  signals: string;
  segmentColor: string;
}> = [
  {
    key: "backing",
    label: "Backing",
    weight: SAFETY_SCORE_PILLAR_WEIGHTS.backing * 100,
    question: "Is there real value behind the token?",
    description: "Tests the quality, transparency, and structure of reserves or collateral.",
    signals: "Assets · Custody · Mechanism",
    segmentColor: "var(--chart-series-blue)",
  },
  {
    key: "exit",
    label: "Exit",
    weight: SAFETY_SCORE_PILLAR_WEIGHTS.exit * 100,
    question: "Can I get my value out?",
    description: "Tests real redemption and market routes at meaningful size, not theoretical liquidity.",
    signals: "Redemption · Depth · Route diversity",
    segmentColor: "var(--chart-series-cyan)",
  },
  {
    key: "control",
    label: "Control",
    weight: SAFETY_SCORE_PILLAR_WEIGHTS.control * 100,
    question: "Who can change or break the system?",
    description: "Tests minting, oracle, bridge, and intervention powers that can harm holders.",
    signals: "Minting · Oracles · Bridges",
    segmentColor: "var(--chart-series-slate)",
  },
];

export function SafetyPillarExplainer() {
  return (
    <section
      className="pharos-card-shell overflow-hidden"
      aria-labelledby="safety-pillar-explainer-title"
    >
      <div className="border-b border-border/50 px-4 py-4 sm:px-6">
        <p className="pharos-label">How to read the score</p>
        <h2
          id="safety-pillar-explainer-title"
          className="mt-1.5 text-lg font-semibold tracking-tight text-foreground sm:text-xl"
        >
          Three questions behind every grade
        </h2>
      </div>

      <div
        className="flex h-1.5 w-full gap-1 bg-background"
        role="img"
        aria-label={`Safety Score pillar weights: ${PILLARS.map((pillar) => `${pillar.label} ${pillar.weight}%`).join(", ")}`}
      >
        {PILLARS.map((pillar) => (
          <span
            key={pillar.key}
            aria-hidden="true"
            style={{
              width: `${pillar.weight}%`,
              backgroundColor: pillar.segmentColor,
            }}
          />
        ))}
      </div>

      <ol className="grid md:grid-cols-3">
        {PILLARS.map((pillar, index) => {
          return (
            <li
              key={pillar.key}
              className="border-b border-border/50 px-4 py-4 last:border-b-0 sm:px-6 md:border-b-0 md:border-r md:last:border-r-0"
            >
              <div className="min-w-0">
                <div className="flex items-baseline justify-between gap-3">
                  <p className="pharos-label">
                    <span className="sr-only">Pillar {index + 1}: </span>
                    {pillar.label}
                  </p>
                  <span className="pharos-numeric text-sm font-semibold text-foreground">
                    {pillar.weight}%
                  </span>
                </div>
                <h3 className="mt-2 text-sm font-semibold leading-snug text-foreground">
                  {pillar.question}
                </h3>
                <p className="mt-1.5 text-xs leading-relaxed text-muted-foreground">
                  {pillar.description}
                </p>
                <p className="pharos-meta mt-3 text-2xs text-foreground/75">
                  {pillar.signals}
                </p>
              </div>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export function SafetyPillarScoringNote() {
  return (
    <p className="text-xs text-muted-foreground">
      Unavailable data feeds and public data awaiting curation do not score. Partial ratings exclude those inputs and
      score the remaining evidence; fewer than two available pillars shows Pipeline gap, not Not Rated.
    </p>
  );
}
