const MIN_REASON_LENGTH = 8;
const SAFETY_RE = /^SAFETY:(.*)$/s;
const PHAROS_ALLOW_RE = /^(pharos-allow-[a-z0-9-]+)\s*(?::|\s--)\s*(.*)$/s;
const ESLINT_DISABLE_RE = /^eslint-disable(?:-next-line|-line)?(?=\s|$)/;
const ESLINT_CONFIG_RE = /^eslint\s/;
const ESLINT_CONFIG_DISABLE_RE = /(?:\bpharos\/|:\s*\[?\s*["']?(?:off|0)\b)/i;
const REASON_SEPARATOR_RE = /\s--\s+([\s\S]*)/;

export const escapeCommentRules = {
  "require-escape-reason": {
    meta: {
      type: "problem",
      schema: [],
      messages: {
        missingReason: "{{kind}} requires a justification of at least 8 characters (use `-- <reason>` on eslint-disable comments).",
      },
    },
    create(context) {
      return {
        Program() {
          for (const comment of context.sourceCode.getAllComments()) {
            const body = comment.value.trim();
            if (comment.type === "Line") {
              const safety = SAFETY_RE.exec(body);
              if (safety) {
                const reason = safety[1].replace(/^\s*--\s*/, "").trim();
                if (reason.length < MIN_REASON_LENGTH) {
                  context.report({ loc: comment.loc, messageId: "missingReason", data: { kind: "// SAFETY:" } });
                }
                continue;
              }
              const allow = PHAROS_ALLOW_RE.exec(body);
              if (allow) {
                const reason = allow[2].replace(/^\s*--\s*/, "").trim();
                if (reason.length < MIN_REASON_LENGTH) {
                  context.report({ loc: comment.loc, messageId: "missingReason", data: { kind: `// ${allow[1]}` } });
                }
                continue;
              }
            }
            const isDisable = ESLINT_DISABLE_RE.test(body);
            const isConfigDisable = comment.type === "Block" && ESLINT_CONFIG_RE.test(body)
              && ESLINT_CONFIG_DISABLE_RE.test(body.split(/\s--\s/, 1)[0]);
            if (!isDisable && !isConfigDisable) continue;
            const reason = (REASON_SEPARATOR_RE.exec(body)?.[1] ?? "").trim();
            if (reason.length < MIN_REASON_LENGTH) {
              context.report({ loc: comment.loc, messageId: "missingReason", data: { kind: "eslint-disable" } });
            }
          }
        },
      };
    },
  },
};
