# Harness and Hooks

## Agent Skills

`.agents/skills/<name>/` holds the canonical files. Both `.codex/skills` and `.claude/skills` are relative directory symlinks to `../.agents/skills`. Edit the canonical tree only.

YAML frontmatter requires the directory `name` and a trimmed, single-line `description` of at most 220 characters stating the action, then “Use …” triggers and “Not for …” exclusions. Optional `metadata` maps strings to strings. Advisory size guidelines are 10 KiB for `SKILL.md` and 25 KiB for the folder excluding top-level `scripts/` (with allowances in `SKILL_FOLDER_BYTE_ALLOWANCES` in `scripts/maintenance/sync-agent-skills.mjs`); size overages emit warnings rather than blocking. Keep repo skills Pharos-specific and use repo-relative paths, not `$CODEX_HOME`. Verify literal paths/claims against source and cite a symbol as `` `SYMBOL` in `repo/path.ts` `` so its home is checked; parity is structural proof, not semantic truth.

Run `npm run check:agent-skills` (in `check:structural`, and selected on its own for skill-only changes) for symlink parity, frontmatter, and skill references: Markdown links and anchors, cited repo paths, `npm run` script names, generated-artifact `--only=` ids, and symbol homes. `node scripts/maintenance/sync-agent-skills.mjs --write` creates or repairs `.claude/skills` and `.codex/skills` symlinks without deleting physical directories.

Multi-branch operational playbooks use compact entries (Trigger And Exclusions, Classify The Operation, Mandatory Core, Branch Reads And Actions, Checks, Completion Evidence); linear skills still state exclusions, validation, and completion evidence. Put branch-only detail in linked `references/` companions. Release/CI skills link [Pre-push readiness](../testing.md#pre-push-readiness), not a local receipt mandate.

## Harness Configuration

Hobotnica is the meta-harness: it assigns each delegate a worktree, brief, and output schema and runs it on Claude Code, Codex, or Antigravity. Every delegate starts from root `AGENTS.md` (Claude Code loads it through `CLAUDE.md`) and the canonical [skills](#agent-skills) tree. Claude's stateless hooks live in `.claude/settings.json`; Codex has no project `config.toml` and its hooks are [opt-in](#local-hook-setup). Model roles and permissions come from the orchestrator or global config, never a tracked repo overlay.

An orchestrator-assigned worktree, branch, and schema count as asked. Delegates stay inside their write scope, push or open PRs only when briefed, and answer in the parent's schema. Cross-model review means a reviewer from a different model family than the author; record both models with the verdict. Without delegation, perform discovery and skeptical reopening sequentially and disclose non-independence.

## Recurring Maintenance

The `maintenance-candidates` job in `.github/workflows/curation-weekly.yml` produces advisory annotation/AI-summary/curation queues weekly with immutable 90-day artifacts; it never publishes or edits reviewed data. [Annotation review](../../.agents/skills/annotations-refresh/SKILL.md) owns source-window completeness, offline replay, and explicit candidate-ID decisions. Pre-launch/funding research still needs current sources and explicit approval; discovery never grants editorial/financial authority.

## Plugins And MCP

No repo-owned plugin/MCP server is needed absent a shareable bundle or live integration that skills/scripts cannot provide. Global plugins are optional; saved workflows must not depend on personal plugin-cache paths.

## Local Hook Setup

Claude's stateless hooks live in `.claude/settings.json`. Codex executable hooks are per-checkout opt-in: review commands, then `PHAROS_INSTALL_CODEX_HOOKS=1 npm run agent:setup`. It writes ignored `.codex/hooks.json`, never global config. Run `npm run agent:doctor -- --json` to inspect runtime, harness hints, hook installation, skill parity, and credential presence without exposing values. [The hook manifest](../../scripts/lib/hook-manifest.mjs) owns both harnesses’ matchers and timeouts.

PreToolUse and Codex PermissionRequest invoke [the fast plain-Node guard](../../scripts/ci/pharos-hook-fast.mjs), which fails closed on malformed JSON and blocks five direct footguns (with realpath/symlink resolution):

1. **Destructive git & main push (`git-destructive`):** direct `git push` to `main`, force push, `git reset --hard`, `git clean -f`, broad `git checkout`/`restore .`, `--no-verify` bypasses, and non-`--merge` `gh pr merge`.
2. **Protected writes & secret leaks (`protected-write`):** direct writes to `.env*` (except `.env.example`), `.dev.vars`, `.git/`, build/generated outputs (`out/`, `.next/`, `build/`, `coverage/`, `dist/`, `src/generated/`, `*.generated.*`), and shell reads/copies (`cat`/`head`/`tail`/`cp`) of local secret files.
3. **Applied or destructive D1 migrations (`migration-sql`):** editing already-applied numbered `worker/migrations/*.sql` files or writing destructive DDL / unreviewed `DELETE FROM` into migration SQL.
4. **Critical `rm -rf` (`rm-critical`):** recursive removal of repo root or critical source/data/workflow directories (`src`, `worker`, `shared`, `functions`, `docs`, `scripts`, `data`, `public`, `.github`, `.agents`, `.git`).
5. **Raw production deploy & remote D1 mutations (`deploy`, `d1-remote-mutation`):** `wrangler deploy`/`versions deploy`/`pages deploy`, package-manager `deploy`, `wrangler d1 migrations apply --remote`, and non-read-only `wrangler d1 execute --remote`.

These checks do not sandbox the shell. Diagnostics (`PHAROS_HOOK_DIAGNOSTICS=1` or `--diagnostics`) optionally append secret-free JSONL metadata (timestamp, harness/event/tool, decision/rule, protected-path count, command digest) to `agents/hook-diagnostics.jsonl` or `PHAROS_HOOK_DIAGNOSTICS_FILE`, rejecting symlinks/hardlinks/FIFOs and never affecting policy.
