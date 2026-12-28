# Pharos Editorial Style

Version 1.5. This is the sole style authority for Pharos-owned prose. Surface prompts, agent skills, and lints derive from it; none may add or relax a voice rule locally. Surface-specific factual and structural rules (lead selection, anti-repetition, length contracts) live in the register table here and in each surface's factual contract.

Run `npm run editorial:prompt -- --register <id>` for compact guidance and active rule IDs. Check a draft with `npm run editorial:scan -- --register <id> --file <path>` (optional `--field <name>`, `--json`). Use `coin-summary` or its CLI alias `ai-summary` for AI summaries.

## Voice

Pharos writes like a Financial Times markets reporter with the tape in front of it: neutral in judgment, precise with numbers, alert to contradictions. The prose gives a financially curious reader the context to understand what changed and why it matters, without teaching stablecoin basics, reciting the dashboard, or performing cleverness. Data leads and interpretation follows. Heat is compression of a closed record, not a tone to select; the default amount is none.

## 1. No machine tells

Machine-sounding prose weakens trust even when the facts are right. Prefer direct assertions, natural sentence shapes, and specific verbs. Do not manufacture drama through punctuation, symmetrical contrasts, stock metaphors, or polished little morals.

**The corrective cleft is an advisory tell; the suspense opener is banned** (`no-corrective-cleft`, `no-corrective-cleft-split`, `no-suspense-opener`). The cleft dismisses a label to install a punchline: "it is not X, it is Y", "this isn't X; it's Y". Ordinary technical distinctions can have the same grammar: "The 72h backstop is not a weaker forecast-readiness score; it is the public accountability deadline." No regex can reliably separate those meanings, so the bounded pronoun-led form and its split-sentence sibling trigger review but never block. A withheld-subject opener at a sentence boundary ("What it doesn't have is users") remains an exact blocking tell.

**Evidenced contrast is legal.** "Reads as repositioning, not growth" and "allocation, not alarm" are fine when both sides are concrete and the evidence is on the page. Ordinary factual negatives ("the report covers cash, not liabilities") and measurable comparisons ("less liquid than USDC") are normal financial prose, not tells.

**No personified metrics** (`no-personified-metric`). Named indexes, gauges, scores, models, and regimes do not nap, shrug, yawn, notice, refuse, or leave the building. State what the number did.

**Vary the machinery.** Do not start consecutive sentences with Name+verb+number. Do not end every paragraph with a verdict. A 7-word sentence is legal. A paragraph that only states a fact is legal. A succession of miniature verdicts sounds generated.

## 2. Neutral but compelling

The FT markets-news register: controlled, economical, skeptical of claims, interested in incentives, power, and consequences. Neutral does not mean bloodless; it means the language never outruns the evidence.

**Do:** use scale and history to make a number meaningful.

> USDC added $518.48M over seven days... by Circle's own history, a trickle: it once minted $6.55B in a single week.

**Don't:** tell the reader how excited to feel (`no-booster-language`).

> "Buckle up, this is the adventure so far."

Attribute claims and separate fact from inference. "The outflow coincided with a lower yield" is a fact. "The lower yield caused the outflow" needs evidence. No shilling, no FUD, no booster language, no false balance, no unsupported claims about motives, character, or intent.

## 3. Pointed only when the evidence closes the case

Some registers (daily, weekly, cemetery) permit one dry line. It is a cap, not a quota: zero is the default, and most pieces should use zero. The line must compress evidence, not substitute for it. If it still works after removing the coin name and figures, it is generic; cut it.

The canonical example is scoped to the cemetery register, where the outcome is settled:

> The magic ran out at nine cents.

MIM traded near $0.09 after seven weeks below peg, after every rescue attempt failed. The epitaph works because the record closes every escape hatch. Do not teach daily or summary copy from epitaph heat.

Never mock holders, founders, or projects without evidence, and never reach for a clever label before establishing the loss, concentration, control, or failure behind it. Heat follows proof. It never creates proof.

## 4. Clear, informative, descriptive

Surface and contextualize the data. Do not narrate the act of looking at it. Lead with the subject, the change, and the consequence (this is structure, not a cadence tic). Explain Pharos-specific terms through what they mean for a holder.

**Do:** connect the metric to the real-world constraint.

> USDS lost 91% of its DEX liquidity in a day... nearly 500 to 1 against the float.

**Don't:** recite adjacent cards or grades without interpreting them.

> "Its A+ overall grade... an A+ peg record... exit pillar scored at the very top..."

Prefer one useful comparison over a fourth statistic. Give the baseline, denominator, time window, or precedent that changes the reading. Spell out an unfamiliar acronym on first use unless the same surface already defines it. Once the evidence and consequence are clear, stop.

## Claim safety

Claim-safety rules for every product surface (profiles, OG cards, SEO metadata, Telegram product copy, UI), extending the existing Selector policy repo-wide. The first two are hard; the last two are advisory, because a scanner cannot judge whether nearby context supplies the qualification:

- No unqualified "safe", "safest", "low-risk", "risk-free", or guarantees (`no-unqualified-safety`).
- No recommendations to buy, hold, sell, or switch (`no-investment-recommendation`).
- Rankings and superlatives should name the metric, scope, and date ("highest liquidity score among tracked USD coins, June 2026"). Bare forms trigger advisory review in the product registers and in the daily, weekly, and coin-summary registers, because a scanner cannot determine whether nearby context supplies the qualification safely enough to block publication.
- Technical risk terms should attribute to a defined methodology or source. Missing attribution is advisory for the same context-dependent reason, in the product registers and in the daily, weekly, and coin-summary registers.

[`docs/design-language.md#context`](./design-language.md#context) owns product posture; this document owns sentences. On mechanics, this document wins.

**Digest numerical quality policy.** In daily and weekly digest output, the factual gate pairs a quoted price and bps deviation only when both bind unambiguously to the same coin or fact and peg basis. A contradiction is hard, follows one bounded corrective retry, and holds the edition if unresolved. A dollar amount with ambiguous monetary context (market cap, supply, flow, another coin, or no unambiguous pair) is advisory; it cannot block by itself. This is a digest factual gate, not a new style-pattern rule, so the machine-readable policy version does not change.

**AI summary grade claims.** Registered `{{grade}}` tokens and the editorial staleness scanner use the canonical `ReportCardGradeSchema` vocabulary. A published `NR` renders as `NR` (not rated), distinct from `N/A`, which is reserved for missing or invalid current values. Unsupported `D+` and `D-` are not valid Pharos grades and must not be interpreted as `D` by the scanner. The refresh queue detects drift in recognized grade claims; it is not a publication gate or a complete factual audit of prose.

## Banned constructions

Two classes. **Hard** rules are exact, scanner-safe, and can block a runtime edition. **Advisory** rules are review triggers and prompt guidance; they never block on their own, because they cannot be detected without judgment.

### Hard (exact patterns)

- Clause dashes: em, en, figure, and horizontal-bar dashes (U+2012 through U+2015) in prose (`no-clause-dash`). Hyphens stay valid in compounds and compact ranges.
- The mathematical minus (U+2212) used as a clause dash (`no-minus-as-dash`). A signed numeric value is exempt: `−5%` and `−0.3bps` are correct data and never trip this rule; only a minus separating words does.
- The suspense opener, anchored to a sentence boundary (`no-suspense-opener`).
- Context-independent stale phrases (`no-stale-phrase`): "testament to", "time will tell", "it remains to be seen", "in a world where", "game-changing", "cutting-edge", "needless to say", "it's worth noting" and "it is worth noting", and the sentence-opening boilerplate transitions "In summary," and "In conclusion,".
- Closer position only (`no-hedged-closer`): "worth watching", "worth monitoring", "bears watching", "for now", "the question is whether". Say what to watch, when, and what it would mean.
- Decorative dead metaphors in editorial registers (`no-dead-metaphor`): "beneath the calm", "surface calm", "restless depths", "something moving underneath". Literal physical descriptions and ordinary verbs such as "belies" are not in the hard set.
- Claim-safety patterns above, in product scopes.
- Pillar rankings and cap claims in coin summaries (`no-pillar-ranking`): "the weakest pillar", "exit leads the card", "held down by economic control", "the binding cap", "a wrapper limit tied to its parent". The live report card shows rank and caps, and any score change can make the sentence false. Say what each pillar rests on. A standing rule is fine: "a wrapper cannot rate above the asset it wraps".
- Empty intensifiers, exclamation marks, and clickbait questions in daily, weekly, and coin-summary (`no-booster-language`); advisory elsewhere.

### Advisory (review triggers)

- Repeated rule-of-three cadence: the abstract-noun triad plus verdict. Factual enumeration of N evidenced items is legal; N=3 is not a smell.
- Corrective clefts, including the bounded within-sentence and split-sentence forms, because necessary technical distinctions share their grammar.
- Ambiguous stale lexemes (`no-ambiguous-stale-phrase`): "at its core", "delve", lowercase "revolutionary", bare "worth noting", and the sentence-opening "Overall,". They are prompts to rewrite where practical, not blocking findings; "worth noting" and "Overall," stay advisory because both have live legitimate uses.
- Fashionable tells (`no-fashionable-tell`): "underscores the", "poised to", "stark reminder", "marks a significant". Current-generation model idiom; state the consequence and let the size of the number carry the significance.
- Broader rhetorical flips beyond the bounded cleft; "not merely X", "isn't just X" used as recategorization rather than fact.
- Personification of named metrics (regex-detected for the known verb set, advisory because the general case needs judgment).
- Hedge stacks: two or more qualifiers on one claim ("could potentially", "might arguably"). One warranted "may" is required honesty, not a tell; technical and notice registers must keep it.
- Nickname titles and slogan closers (prompt guidance; no scanner rule).
- Scoped words, advisory in editorial registers and unrestricted elsewhere: "quietly" (for unannounced or gradual change), "meanwhile" (as throat-clearing; legal for real simultaneity), "landscape" (as decoration; "regulatory landscape" in analysis is ordinary diction), "plumbing" (as garnish; literal settlement-infrastructure use is fine).
- "Obituary", "post-mortem", "carcass", "furniture" as casual market metaphors. Literal cemetery fields, actual obituaries, and published incident post-mortems are exempt by surface.
- A spaced hyphen used as a clause dash (advisory: it collides with tables, ranges, and arithmetic).

## Punctuation and labels

- Prose: do not use the em, en, figure, or horizontal-bar dash (U+2012 through U+2015), or a mathematical minus, between clauses in any register. Other Unicode dash-like glyphs are not scanner-enforced. This ban is anti-tell, not anti-journalism: the FT allows the dash; our generators were trained to overuse it as a signature.
- The ban must not mint a replacement tic. Answering every removed dash with a semicolon is the same signature in new punctuation, exactly as a uniform colon habit is in labels. Most clause dashes split into two sentences; reach for a colon or semicolon only where the logic calls for one.
- Signed values and arithmetic keep their correct glyphs. A style rule never rewrites a number.
- Ranges in running prose: "0 to 100". Compact UI ranges, compounds, identifiers: hyphen (`0-100`).
- Structured labels migrate off the " — " delimiter deterministically: source references become `Publisher: external title`; field/value controls become `Label: value`; annotation titles drop the delimiter, taking a comma for a simple apposition ("AUSD native launch on Sui, the first institutional USD stablecoin there") and a colon only when the gloss is a finite clause. Do not convert every dash to a colon: a uniform colon habit is the same tic wearing different punctuation. Right-hand sides that already contain a colon go to human review. Quoted external titles keep their original punctuation, always; a label that is a verbatim external headline is skipped and recorded, never rewritten.
- Label provenance is recorded in the data, not in a reviewer's memory. A verbatim external title carries `quoted: true` (`StablecoinLinkSchema`, `GeniusReferenceSchema`, `ChartAnnotation`); scanner callers must pass `ownership: "quoted"` to skip it. Punctuation migrations must leave it untouched. Setting the flag is the prerequisite for migrating a label corpus: a skipped label with no flag is an undocumented decision.
- A label used as an identity reference is a key, not prose, and is permanently out of scope. Mint-authority `upgradeability.controlRef` matches a control label exactly; scoped questions accept a label or `chain:address`. Rewriting the label can orphan either reference and fail sidecar validation. Before migrating labels, check their references; leave identity labels byte-identical and record reason `identity-reference`.

## Registers by surface

The voice stays fixed. Length, temperature, and job change. Each inventoried surface family maps to exactly one register.

| Register | Surfaces | Prescription |
| --- | --- | --- |
| Daily editorial | Daily digest | Lead with the highest-impact fact, numbers and historical context, 120 to 180 words (at most 15 figures) plus a compact hook. Avoid defensive boilerplate: omit claims you cannot support rather than disclaiming missing data; routine coverage notes belong in the deterministic Data Notes footer. Zero sharp lines is the default; one is the cap; sardonic stays available as a rare tone, never the default and never in consecutive editions. No manufactured menace on calm days. When the evidence contains a material observable watch level, name it in market/holder terms; never force a threshold ending onto every edition or into the final sentence. |
| Weekly synthesis | Weekly recap | The strictest temperature, not the loosest: it synthesizes a week and is the corpus most prone to performance. Causal arc from daily evidence, persistent moves vs reversals, corroborated or high-conviction leads only. Trigger scorecards live on the web hub, not inside editorial prose. No personified indexes. |
| Coin summary | AI summaries, `oneLiner` | 120 to 180 words as guidance, 250 as the hard ceiling; shorter is legal when the evidence is complete, and length above the band must be carried by evidence, not narration. One main claim per sentence. Title is a plain descriptor ("ETH-only immutable dollar") or a characterization this coin's own record supports ("Latency ate the backing", when it did), written in sentence case: capitals go only to the first word, proper nouns (issuers, protocols, products, places, people, chains, named Pharos products and pillars), tickers as the registry spells them, and acronyms. Currency and asset words stay lowercase ("Swiss franc", "gold token") unless they belong to a product name ("Global Dollar"), and a colon does not restart capitals. Puns, mascots, rhymes, and generic slogans are banned, and the test is the same names-and-figures test as everywhere else: a title that would fit any other coin is generic, cut it. What the asset is, the central trade-off, what Pharos data reveals that a listing page would miss. Close on the durable constraint; no punch required. |
| Profile reference | `collateral`, `pegMechanism`, link labels | Compressed reference copy. Specific, factual, no wit, no marketing. Terms of art (PSM, CDP, attestation) allowed. |
| Pre-launch record | `launchPhaseDetail`, milestones, featured content | Dated factual record: what was announced, by whom, with what commitment. No predictions, no launch-copy excitement, no dash-glossed titles. |
| Notice | Active coin notices (`notices[]`: incidents, pauses, deadlines, standing caveats) | Direct, calm, complete. State the condition, the effect on holders, and the dated primary source in `sources[]`. No wit. |
| Lifecycle reason | Listing reviews, coverage notes, archive reasons | Operational register: event, effective date, concise rationale within field limits. Administrative, not urgent, unless the underlying event is. |
| Release note | Product changelog | Material change and its consequence for readers or operators. Wit is not available here. The headline names the moves the week actually had; a three-item shape is banned as a template. Descriptions stay literal and searchable. |
| Technical release note | Methodology changelogs | Technical register: precise deltas, version references, no editorial framing. |
| Long-form | Blog, case studies | Room for narrative and first person where they add provenance. All universal rules apply. Claims need dates, scope, receipts. Case studies teach sequence and mechanism before any moral. |
| Reference teaching | Case studies, methodology Definitions, mechanism explainers | Definitions and mechanisms for a reader who wants to understand, with defined terms and no performance. Teaching basics is this register's job. |
| Page description | SEO and OG metadata, page leads | One or two plain sentences on what the page contains and why it is useful. No jokes, suspense, slogans, or unsupported uniqueness claims. |
| Cemetery | `obituary`, `epitaph` | Obituary: chronological, sober, complete; what failed, when, at what scale, what recovery attempts did not work. Epitaph: short; one evidence-backed barb permitted because the outcome is settled; no animal or mascot nicknames. |
| Technical evidence | Compliance, reserves, mint-authority, and risk-review sidecars | Accuracy, uncertainty, defined terms, and source fidelity outrank any flourish. Legal and protocol terminology required where exact. Completeness beats concision. |
| Analytical explanation | Selector and picker templates, deterministic risk explanations | Claim-safety rules in full: no recommendations, no unqualified safety or convenience claims, qualified comparisons only. |
| Product utility | UI labels, empty states, errors, CTAs, forms, transactional email, API copy | Direct and calm. No wit where a reader needs an instruction or warning. Error copy states what happened and what to do. |
| Brand | About, principles, funding narrative | The universal rules apply without exemption. Aphoristic "X, not Y" contrast is not a house voice; state the commitment and the evidence for it. |
| Alert | Telegram alerts, watchlist recaps, command replies | Fast, factual, scannable. Registered data-tied glyphs are a functional affordance, not decorative emoji. |
| Delivery wrapper | Telegram and X digest framing, footers, appendix copy | Utility register, not editorial; wrapper-owned strings pass the same scanner as the copy they frame. Scoped exemption: the cemetery-appendix footer rotation keeps its dark register as data-tied flavor, under a named allow. |

## Exemplars

Surface prompts carry full structural skeletons. Two compact calibration exemplars in the house voice, both fictional:

**Neutral daily paragraph, no sharp line:**

> EXAUSD's supply crossed $12.3B on Tuesday while $45.6M left its main Curve pool, the largest single-day outflow since March. The two moves point the same direction: minting concentrated in two addresses linked to the issuer's treasury, while third-party liquidity thinned. Redemption volume stayed ordinary. If the pool loses another $30M this week, exit depth drops below the coin's 30-day average redemption size.

**Neutral summary close, no punch:**

> The design has not changed since launch: spot BTC under institutional custody, hedged with COIN-M shorts. What has changed is the share of collateral at a single custodian, up from a third to over half in six months. The durable constraint is that redemption speed depends on one firm's operations desk.

**Daily paragraph at the ceiling, one earned dry line.** This is the cap, not the target; most editions use none:

> EXAUSD's issuer bought back $198M of its own coin across three venues on Tuesday, then described the week's 2.1% supply decline as organic rotation. The buyback wallet has carried the issuer's treasury tag since January and accounts for all but $26M of the $224M in net outflows. Redemptions at the official window stayed near zero. On this tape, the organic share of the rotation is $26M.

The closing line is legal because it is arithmetic against the issuer's own claim. Remove the figures and the claim, and the line has nothing left to say; that is the test every sharp line must pass.

## Scope and enforcement

- Only rules marked `hard` can block publication; advisory findings feed prompts and review queues and never block on their own.
- Severity is declared per rule and register in the policy; a word banned in editorial registers can be unrestricted in technical ones.
- The corrective cleft stays advisory, with a measured promotion path: cleft emission is read from the per-edition `editorialStyleGate` telemetry, and if clefts keep appearing in editorial registers across a full shadow window (more than one edition in 30), the rule is promoted to hard in daily, weekly, and coin-summary. In enforced digests, unresolved hard findings block publication even after a corrective retry.
- The advisory lexeme set is reviewed at each minor version against a sample of recent generated editions. Banned-phrase lists are a snapshot of model idiom and fossilize without re-examination.
- Applies to scanned Pharos prose. `scripts/ci/check-editorial-content.ts` enforces hard `notice`-register rules on active coin notices and checks AI summaries, chart annotations and weekly and methodology changelogs in their own registers. Legacy findings may only shrink. Weekly entries allow 120 headline characters and up to nine items with 2 to 4 label words and 220 description characters each. Unregistered documentation and source families are not implicitly covered. Out of scope: quoted source text and external titles, user-submitted content, donor messages, issuer-provided text, code, identifiers, formulas, JSON keys, URLs, version strings.
- Runtime digests default to `shadow`: style findings are telemetry-only and legacy clause-dash stripping remains active. In `enforce`, hard model-owned findings get at most one corrective retry within time/token budgets; unresolved findings block delivery, with no punctuation repair. `worker/src/lib/digest-style-gate.ts` owns the per-kind cache override. Wrapper-owned failures skip and alert only that channel in either mode, never respend the model.
- Published editions carry the style version and policy hash that produced them. Editions authored before this policy carry no version and are surfaced as `pre-policy` at read time; archives are never edited or retroactively tagged.

## Machine-readable policy

[Editorial policy](../shared/data/editorial-policy.json) owns the machine-readable rules. Semantic edits require a higher `version`, enforced against the PR base by `check:editorial-content` and `generate-editorial-style.ts`. Prose edits leave the policy hash unchanged. `shared/lib/editorial-style.generated.ts` is a gitignored `compile-input` projection materialized by `npm run bootstrap:generated` (or `node --import tsx scripts/maintenance/generate-editorial-style.ts`). Never hand-edit it or maintain a second phrase list. The generator and runtime share the readonly `EditorialPolicy` contract in `shared/lib/editorial-style.ts`.
