// Direct pre-tool safety hooks use the fast plain-Node entrypoint.
const codexTools = "^(Bash|apply_patch|exec_command)$";
export const HOOK_MANIFEST = Object.freeze({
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
      const script = legacy ? "pharos-change-contract.ts" : "pharos-hook-fast.mjs";
      const path = harness === "claude"
        ? `"$CLAUDE_PROJECT_DIR"/scripts/ci/${script}`
        : `"$(git rev-parse --show-toplevel)/scripts/ci/${script}"`;
      const command = `node ${legacy ? "--import tsx " : ""}${path} --hook=${entry.flag}`;
      return [[event, [{ matcher, hooks: [{ type: "command", command, timeout: entry.timeout }] }]]];
    })),
  };
}
