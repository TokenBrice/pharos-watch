import { parse } from "@typescript-eslint/parser";

const MIN_REASON_LENGTH = 8;
const SAFETY_RE = /^SAFETY:(.*)$/s;
const PHAROS_ALLOW_RE = /^(pharos-allow-[a-z0-9-]+)\s*(?::|\s--)\s*(.*)$/s;
const ESLINT_DISABLE_RE = /^eslint-disable(?:-next-line|-line)?(?=\s|$)/;
const ESLINT_CONFIG_RE = /^eslint\s/;
const SELF_RULE_RE = /\bpharos\/require-escape-reason\b/;
const REASON_SEPARATOR_RE = /\s--\s+([\s\S]*)/;
const INLINE_DIRECTIVE_FAST_RE = /eslint-disable|\/\*\s*eslint\b/;

const MESSAGES = {
  missingReason: (kind) =>
    `${kind} requires a justification of at least 8 characters (use \`-- <reason>\` on eslint-disable comments).`,
  cannotSelfDisable: () =>
    "pharos/require-escape-reason cannot be disabled inline; justify the target rule with `-- <reason>` instead.",
  parseFailure: () =>
    "Unable to parse file containing inline ESLint directives for pharos/require-escape-reason verification.",
};

function decodeDirectiveEscapes(text) {
  return text
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\\//g, "/");
}

function findEscapeCommentViolations(comments) {
  const violations = [];
  for (const comment of comments) {
    const body = comment.value.trim();
    if (comment.type === "Line") {
      const safety = SAFETY_RE.exec(body);
      if (safety) {
        const reason = safety[1].replace(/^\s*--\s*/, "").trim();
        if (reason.length < MIN_REASON_LENGTH) {
          violations.push({ loc: comment.loc, messageId: "missingReason", data: { kind: "// SAFETY:" } });
        }
        continue;
      }
      const allow = PHAROS_ALLOW_RE.exec(body);
      if (allow) {
        const reason = allow[2].replace(/^\s*--\s*/, "").trim();
        if (reason.length < MIN_REASON_LENGTH) {
          violations.push({ loc: comment.loc, messageId: "missingReason", data: { kind: `// ${allow[1]}` } });
        }
        continue;
      }
    }
    const isDisable = ESLINT_DISABLE_RE.test(body);
    const isConfigDirective = comment.type === "Block" && ESLINT_CONFIG_RE.test(body);
    if (!isDisable && !isConfigDirective) continue;
    const head = decodeDirectiveEscapes(body.split(/\s--\s/, 1)[0]);
    if (SELF_RULE_RE.test(head)) {
      violations.push({ loc: comment.loc, messageId: "cannotSelfDisable", data: {} });
      continue;
    }
    const reason = (REASON_SEPARATOR_RE.exec(body)?.[1] ?? "").trim();
    if (reason.length < MIN_REASON_LENGTH) {
      violations.push({ loc: comment.loc, messageId: "missingReason", data: { kind: "eslint-disable" } });
    }
  }
  return violations;
}

export const escapeCommentRules = {
  "require-escape-reason": {
    meta: {
      type: "problem",
      schema: [],
      messages: {
        missingReason: "{{kind}} requires a justification of at least 8 characters (use `-- <reason>` on eslint-disable comments).",
        cannotSelfDisable: "pharos/require-escape-reason cannot be disabled inline; justify the target rule with `-- <reason>` instead.",
      },
    },
    create(context) {
      return {
        Program() {
          for (const violation of findEscapeCommentViolations(context.sourceCode.getAllComments())) {
            context.report(violation);
          }
        },
      };
    },
  },
};

const pendingSources = new Map();

// Runs after ESLint filters inline disable directives so blanket `/* eslint-disable */`,
// `// eslint-disable-line`, and self-disabling directives targeting `pharos/require-escape-reason`
// cannot silently suppress escape-reason enforcement.
export const escapeCommentProcessors = {
  "escape-comments": {
    meta: { name: "escape-comments", version: "2" },
    supportsAutofix: true,
    preprocess(text, filename) {
      if (INLINE_DIRECTIVE_FAST_RE.test(text)) {
        pendingSources.set(filename, text);
      } else {
        pendingSources.delete(filename);
      }
      return [text];
    },
    postprocess(messages, filename) {
      const existing = messages[0] ?? [];
      const text = pendingSources.get(filename);
      pendingSources.delete(filename);
      if (!text) return existing;

      let comments;
      try {
        comments = parse(text, {
          comment: true,
          loc: true,
          filePath: filename,
          jsx: !/\.[cm]?ts$/i.test(filename),
        }).comments ?? [];
      } catch {
        if (existing.some((msg) => msg.fatal)) return existing;
        return [
          ...existing,
          {
            ruleId: "pharos/require-escape-reason",
            severity: 2,
            message: MESSAGES.parseFailure(),
            line: 1,
            column: 1,
          },
        ];
      }

      const isSuppressedEscape = (msg) =>
        msg.ruleId === "pharos/require-escape-reason"
        && Array.isArray(msg.suppressions)
        && msg.suppressions.length > 0;
      const kept = existing.filter((msg) => !isSuppressedEscape(msg));
      const seen = new Set(
        kept
          .filter((msg) => msg.ruleId === "pharos/require-escape-reason")
          .map((msg) => `${msg.line}:${msg.column}`),
      );
      const extras = [];
      for (const violation of findEscapeCommentViolations(comments)) {
        const line = violation.loc.start.line;
        const column = violation.loc.start.column + 1;
        const key = `${line}:${column}`;
        if (seen.has(key)) continue;
        seen.add(key);
        extras.push({
          ruleId: "pharos/require-escape-reason",
          severity: 2,
          message: violation.messageId === "cannotSelfDisable"
            ? MESSAGES.cannotSelfDisable()
            : MESSAGES.missingReason(violation.data.kind),
          line,
          column,
          endLine: violation.loc.end.line,
          endColumn: violation.loc.end.column + 1,
        });
      }
      return extras.length ? [...kept, ...extras] : kept;
    },
  },
};
