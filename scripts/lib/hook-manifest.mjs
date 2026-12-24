// Only SessionStart needs the TypeScript routing graph.
const codexTools = "^(Bash|apply_patch|exec_command)$";
export const HOOK_MANIFEST = Object.freeze({
  SessionStart: {
    flag: "session-start", timeout: 10,
    codex: "startup|resume|clear|compact", claude: "startup|resume|clear|compact|fork",
  },
  PermissionRequest: { flag: "permission-request", timeout: 5, codex: codexTools },
  PreToolUse: { flag: "pre-tool-use", timeout: 5, codex: codexTools, claude: "Bash|Edit|MultiEdit|Write" },
});

/**
 * @param {"claude" | "codex"} harness
 * @param {boolean} [legacy]
 * @returns {{hooks: Record<string, Array<{matcher: string, hooks: Array<{type: string, command: string, timeout: number}>}>>}}
 */
export function buildHookConfig(harness, legacy = false) {
  return {
    hooks: Object.fromEntries(Object.entries(HOOK_MANIFEST).flatMap(([event, entry]) => {
      const matcher = entry[harness];
      if (!matcher) return [];
      const routing = legacy || event === "SessionStart";
      const script = routing ? "pharos-change-contract.ts" : "pharos-hook-fast.mjs";
      const path = harness === "claude"
        ? `"$CLAUDE_PROJECT_DIR"/scripts/ci/${script}`
        : `"$(git rev-parse --show-toplevel)/scripts/ci/${script}"`;
      const command = `node ${routing ? "--import tsx " : ""}${path} --hook=${entry.flag}`;
      return [[event, [{ matcher, hooks: [{ type: "command", command, timeout: entry.timeout }] }]]];
    })),
  };
}
