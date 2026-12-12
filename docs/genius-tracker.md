# GENIUS Compliance Tracker

**Status: shipped as part of `/compliance/`.** U.S. GENIUS Act metadata is the `genius` metadata extension on each tracked stablecoin. It renders in the canonical [Compliance Tracker](./compliance-page.md) at `/compliance/` and per coin through the Regulatory Standing card (`src/lib/regulatory-standing.ts`) and hero passport item. This doc owns **status criteria, sourcing requirements, and legal framing**; `shared/types/stablecoin-meta-compliance-schemas.ts` owns the enforced schema. The companion is [mica-tracker.md](./mica-tracker.md); the `compliance-research` skill encodes the workflow.

GENIUS = the **Guiding and Establishing National Innovation for U.S. Stablecoins Act** (Public Law, signed 18 Jul 2025), the U.S. federal payment-stablecoin regime. It is an **informational, source-backed tracking surface, not legal advice** — see [Legal framing](#legal-framing--non-goals).

---

## Architectural keystone

GENIUS is static editorial metadata in the compliance sidecar. [Compliance data projection](./compliance-page.md#data-projection) owns generated summary/detail field boundaries, lazy row-fold loading, caching and reference de-duplication.

The tracker uses bundled editorial data. The Worker separately exposes normalized GENIUS profiles through `/api/compliance` and `/api/compliance/:id`. `/api/risk-check` projects authorization status, issuer pathway, regime effectiveness and review date. `genius.issuerEntity` also seeds the Safety Score V9 issuer key (`worker/src/lib/safety-score-v9/extension-mint.ts`), so edit it with that issuer join in mind. Missing `genius` metadata means **"not assessed"** — not "out of scope" and not "non-compliant". This is deliberate: the page distinguishes an unassessed coin (no row) from an explicitly reviewed one.

GENIUS is modeled as a set of **separate public dimensions**, not one broad "compliant" label, because the statute creates distinct questions: is the asset even a payment stablecoin? who is the issuer and on what pathway? what is the federal/state regulator posture? is there a foreign-issuer exception? has there been enforcement? are reserve/redemption disclosures present?

---

## Schema

A dedicated `genius?: GeniusProfile` object on `StablecoinMeta`, sibling to `mica?: MicaProfile` and `jurisdiction?`. Enums live in `shared/types/compliance-vocabulary.ts`. The `GeniusProfile` type is inferred from `GeniusProfileSchema` in `shared/types/stablecoin-meta-compliance-schemas.ts` (`.strict()`, with cross-field `superRefine` rules) and is wired through `shared/lib/stablecoins/schema.ts`. Presentation labels/badges live in `shared/lib/genius.ts`. Regime effective-date state lives in `shared/lib/compliance-regime-state.ts`.

### Fields (`GeniusProfile`)

`GeniusProfileSchema` in `shared/types/stablecoin-meta-compliance-schemas.ts` owns required/optional fields and reference shape. Use the research sections below for applicability, issuer identity, authorization, foreign exception, enforcement, disclosures and dated negative findings; do not infer a legal finding from a schema default or omitted field.

### Zod cross-field rules (Zod-enforced — `check:stablecoin-data` fails otherwise)

The same schema owns strict validation and evidence dependencies. The policy sections below retain the source bars for official status, issuer intent, foreign exceptions, enforcement and negative evidence. Run the [maintenance checks](#maintenance) after editing; do not maintain a second refinement inventory here.

---

## Applicability

The threshold question: is the asset a GENIUS-scope **payment stablecoin** at all?

| Value | Assign when |
| --- | --- |
| `apparent-payment-stablecoin` | Marketed/used as a 1:1 fiat-redeemable payment stablecoin (the in-scope core). |
| `excluded-deposit` | A tokenized bank deposit / deposit token, not a payment stablecoin. |
| `excluded-security` | A tokenized fund share, money-market fund, or other security (SEC-registered or private placement). |
| `excluded-national-currency` | A CBDC or tokenized sovereign currency. |
| `non-payment-token` | A yield/savings wrapper, CDP/over-collateralized DeFi unit, governance or algorithmic unit not offered as a payment instrument. |
| `unclear` | Genuinely ambiguous after review. |

**Assess every active coin, publish only at high confidence.** Every active tracked coin is in scope for research, including the long tail of DeFi-native, savings-wrapper, vault, commodity, and tokenized-fund assets. A row ships only when the classification and every asserted field are supported at high confidence; exclusions state their basis with a sourced `applicabilityBasis` (`non-payment-token`, `excluded-security`, `excluded-deposit`, or `excluded-national-currency` paired with `not-applicable`), or `unclear` when the ambiguity itself is well documented. When the legal issuer, redemption obligation, or scope stays unresolved, leave the row absent. Missing metadata means "not assessed" and marks a research gap, not an implicit exclusion.

---

## Authorization status

The headline `authorizationStatus`. **When uncertain between two statuses, pick the more conservative one** (e.g. `issuer-announced-intent` over `official-application-pending`, `no-public-authorization-found` over `issuer-announced-intent`) and explain in `notes`.

| Status | Assign when | Source bar |
| --- | --- | --- |
| `ppsi-approved` | An official source identifies a domestic **permitted payment stablecoin issuer** approval for this token/issuer. | Regulator or Federal Register reference. |
| `state-qualified` | An official source identifies a **state-qualified** payment stablecoin issuer pathway for this token/issuer. | Regulator/state-regulator or Federal Register reference. |
| `official-application-pending` | A public **regulator** source shows an application/registration is filed and pending. | Regulator or Federal Register reference. |
| `issuer-announced-intent` | Issuer/partner materials signal a GENIUS-era issuance path, but **no token-specific official approval** was found. Detail summaries describe that signal, not an announced authorization plan or filed application. | Issuer disclosure/filing or stronger. |
| `no-public-authorization-found` | A **dated negative-evidence review** found no qualifying public approval, application, or registration. | `negativeEvidenceReview` required. |
| `not-applicable` | The reviewed asset is outside the tracked GENIUS payment-stablecoin authorization posture (pairs with an excluded/`non-payment-token` applicability). | — |
| `unknown` | Public posture not resolved from available sources. | — |

Detail summaries describe `unknown` as an unresolved public GENIUS posture, including when a dated review exists. An absent profile remains unassessed; unresolved evidence does not imply the issuer has never been reviewed or support an authorization conclusion.

**HARD RULE:** never assert `ppsi-approved`, `state-qualified`, or `official-application-pending` without a regulator-grade reference that names the issuer of *this* token (not a same-name affiliate). No fabricated approvals. While the regime is in rulemaking (see [Regime state](#regime-state--effective-date)), genuine `ppsi-approved`/`state-qualified` rows should be exceedingly rare — most honest answers are `issuer-announced-intent` or `no-public-authorization-found`.

---

## Issuer pathway

`issuerPathway` records which GENIUS issuer route applies:

| Value | Meaning |
| --- | --- |
| `idi-subsidiary` | Subsidiary of an insured depository institution. |
| `federal-qualified-nonbank` | Federally qualified non-bank payment stablecoin issuer. |
| `state-qualified` | State-qualified issuer under a comparable state regime. |
| `foreign-registered` | Foreign issuer operating under the foreign-issuer exception. |
| `unknown` | Pathway not resolved. |
| `not-applicable` | Asset is out of scope. |

`primaryFederalRegulator` and `stateRegulator` qualify the pathway when known.

During rulemaking, avoid using `issuerPathway` for a merely theoretical route.
Use `unknown` unless public evidence supports the issuer's current or announced
GENIUS route. If product copy needs to show a likely future route, add a
separate future-looking field rather than overloading `issuerPathway`.

---

## Foreign exception posture

For non-U.S. issuers, `foreignExceptionStatus` tracks the GENIUS foreign-issuer pathway: `registered-exception`, `comparability-determined`, `registration-pending`, `not-qualified`, `not-applicable`, `unknown`. A `registered-exception` claim requires `foreignExceptionEvidence` with a federal-grade reference.

## Enforcement posture

`enforcementStatus`: `no-public-action-found`, `warning-or-notice`, `prohibited-or-revoked`, or `unknown`. It is optional with no schema default; author a dated finding explicitly. The two action states require a regulator-grade reference.

## DASP offer/sale posture

`daspOfferSaleStatus` tracks digital-asset-service-provider offer/sale restrictions on the token: `not-yet-restricted`, `restricted`, `foreign-lawful-order-condition-active`, `not-applicable`, `unknown`. While the regime is pre-effective, `not-yet-restricted` is the common posture for in-scope U.S.-marketed tokens.

## Reserve & redemption disclosure

`reserveDisclosurePresent` / `reserveDisclosureUrl`, `redemptionPolicyPresent`, and `monthlyAttestationPresent` capture the public disclosure footprint GENIUS will require. Record what is **publicly present today**; presence of `reserveDisclosurePresent: true` requires a URL. Each flag is a separate finding: an issuer reserve dashboard supports `reserveDisclosurePresent`, operative redemption terms support `redemptionPolicyPresent`, and only a published attestation series supports `monthlyAttestationPresent`. A planned or promised attestation is not a published one, and issuer disclosures are not independent verification of supply.

Reserve-report dates have one authority: `proofOfReserves.latestReport`; [stablecoin-data.md](./stablecoin-data.md#registry-editing-entry) owns the `periodEnd`/`publishedAt` semantics, the signed stand-in and the `reviewReference` rendering, and [compliance-page.md](./compliance-page.md#data-projection) carries that canonical report for GENIUS. Neither date is inferred from the other or from the compliance review date, and a missing report or unknown dates fabricate no latest-report note. GENIUS has no separately authored latest-report date.

A legacy GENIUS-only date whose semantics were not established stays in that report's `reviewReference: { date, reviewedAt, dateKind: "unspecified" }` with its original report sources, reviewer, confidence and assurance metadata; it displays only as a review reference qualified `as of <reviewedAt> review`, never as a latest period end or publication date. Older review details remain review-qualified in compliance sidecar notes.

---

## Sourcing & source kinds

Map token → legal issuer entity → public posture. Confirm every source names this token's issuer, not merely an affiliate or general license. Assign [applicability](#applicability) first and apply the [authorization criteria](#authorization-status); unresolved scope, issuer, or redemption obligations leave the row unassessed rather than guessed. This mapping is manual and not cleanly API-able; treat it like the `reserve-research` / `compliance-research` editorial workflows.

`GeniusReference.sourceKind`, in descending authority for U.S. authorization claims:

1. `federal-register` — Federal Register notices/rules.
2. `federal-regulator` — OCC / Federal Reserve / FDIC / NCUA / FinCEN / OFAC / Treasury releases and bulletins.
3. `state-regulator` — state banking/financial regulator sources.
4. `foreign-regulator` — non-U.S. regulator materials. These can support foreign licensing context but do **not** satisfy U.S. GENIUS approval/application rules.
5. `statute` — enacted statutory text such as Congress.gov Public Law materials.
6. `regulator-directory` — regulator-maintained public directories or registries that identify licensed entities without being a token-specific GENIUS approval.
7. `issuer-filing` — issuer filings/registrations.
8. `issuer-disclosure` — issuer whitepapers, GENIUS-pathway statements, transparency pages, and issuer-operated reserve dashboards.
9. `auditor-report` — third-party accountant/auditor reserve attestations or assurance reports, not issuer dashboards.
10. `news` — reputable reporting (weakest; never sufficient alone for an official status).

Only `federal-register`, `federal-regulator`, and `state-regulator` satisfy the schema's regulator-grade source requirement for official U.S. GENIUS approval/application statuses. `foreign-regulator`, `statute`, and `regulator-directory` are useful evidence, but they are not substitutes for a token-specific U.S. approval, pending application, or registered foreign-issuer exception.

Always include `sourceDate` / `accessedAt` where available so the review is dated.

### Negative-evidence review

`no-public-authorization-found` is an honest, dated **negative** conclusion, not an absence of work. Its `negativeEvidenceReview` must list the `sourcesChecked` (regulator bulletins, Federal Register, issuer pages), a `summary` of what was looked for and not found, and a `reviewer` + `reviewedAt`. Refresh the date when re-verified.

---

## Regime state & effective date

GENIUS effective-date and rulemaking-phase state is centralized in `shared/lib/compliance-regime-state.ts` (`GENIUS_REGIME_STATE`), **not** per coin. `rulemakingPhase` ∈ `pre-rulemaking` | `proposed-rules` | `final-rules-issued` | `effective`. [Public Law 119-27, section 20](https://www.congress.gov/119/plaws/publ27/PLAW-119publ27.pdf) sets the earlier of 120 days after qualifying final implementing regulations or 18 months after enactment on July 18, 2025 (the January 18, 2027 statutory fallback, unless enacted law changes it). A proposal or procedural interim rule does not by itself establish that final-regulations trigger. Keep three source types distinct in `sourceReferences`: final implementing regulations (which select `final-rules-issued`), procedural or interim final rules, and Paperwork Reduction Act forms notices. Comment deadlines on proposals and notices are follow-up review dates, not effective-date authority or a phase transition.

Effectiveness requires an explicitly reviewed state update and Pages release on January 18, 2027 or a verified earlier legal effective date. Record the exact qualifying issuance, source dates and statutory calculation before changing `finalRulesIssuedAt` or `effectiveDate`; final issuance first selects `final-rules-issued`, never immediate `effective`. Calendar time alone cannot move rows in the shipped static bundle. Retain the current sourced state until that release is authorized.

`/compliance/genius-act/` is the dedicated static hub for this regime; its composition lives in [Compliance Tracker regime hubs](./compliance-page.md#regime-hubs). The compliance page renders **Implementation Watch** separately from the main authorization table while `rulemakingPhase !== "effective"`. Pre-launch coins remain in Watch even after effectiveness. That is a permanent lifecycle boundary: a coin becomes eligible for the main table only after normal catalog activation **and** regime effectiveness. Neither condition upgrades issuer authorization statuses, and issuer-specific approval evidence cannot bypass the phase gate. Frozen, quarantined and delisted assets remain excluded. `sourceReferences` cites the reviewed regulator sources; keep `reviewedAt` current when re-verified. Legal and catalog approvals remain separate.

---

## Maintenance

After `genius` metadata edits:

```bash
npm run bootstrap:generated
npm run check:stablecoin-data
npm run check:generated-artifacts
```

After route/crawlability edits: `npm run typecheck`, `npm run build`, `npm run seo:check`.

Ongoing refresh runs through the `compliance-research` skill (`genius` regime for a single coin or audit; `both` for a broad MiCA + GENIUS pass). GENIUS status is a tracked attribute, **not** a methodology-scored value — assignment criteria live in this doc, not in `/methodology` versioning.

Pre-registered quasi-experimental design and immutable December 2026 baseline archive for the 2027-01-18 statutory effective date live in [Pre-Cliff MiCA / GENIUS Baseline](./process/pre-cliff-baseline.md).

---

## Legal framing & non-goals

- The tracker is **informational and sourced**, explicitly **not legal advice**; the page surfaces this.
- Never fabricate an approval. Official statuses (`ppsi-approved`, `state-qualified`, `official-application-pending`) require regulator-grade references that name *this* token's issuer.
- "Not assessed" (no `genius` row) is a research gap, never an implicit exclusion. Every active coin is researched, but a row ships only at high confidence; exclusions state their applicability basis.
- **Non-goals:** no automated regulatory scraping; no per-coin compliance scoring; no implication that the regime is effective while it is in rulemaking.
