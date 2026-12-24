// The plain-Node hook owns the implementation. These interfaces also type-check it via JSDoc.
export type UnknownRecord = Record<string, unknown>;

export interface HookViolation {
  file?: string;
  reason: string;
  rule: HookRuleId;
}

export type HookRuleId =
  | "deploy"
  | "d1-remote-mutation"
  | "git-destructive"
  | "malformed-hook-input"
  | "migration-sql"
  | "opaque-shell"
  | "protected-write"
  | "shell-indirection";

export interface CommandOptionValue {
  found: boolean;
  value: string | null;
}

export interface HookInputResult {
  input: UnknownRecord;
  malformed: boolean;
}

export interface HookInputDeps {
  readStdin?: () => string;
}

export type HookMode = "pre-tool-use" | "permission-request" | "session-start";

export {
  withHookRule,
  findShellCommandViolation,
  findPreToolUseViolation,
  findPermissionRequestViolation,
  hookEventName,
  getHookHarness,
  appendHookDiagnostic,
  readHookInput,
  buildToolDenyOutput,
  buildPermissionRequestDenyOutput,
  buildPreToolUseHookOutput,
  buildPermissionRequestHookOutput,
} from "../ci/pharos-hook-fast.mjs";
