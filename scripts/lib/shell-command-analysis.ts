// The plain-Node hook owns the implementation. These interfaces also type-check it via JSDoc.
export interface ShellInvocation {
  readonly name: string;
  readonly packageSpec?: string;
  readonly tokens: readonly string[];
}

export interface AnalyzedShellInvocation extends ShellInvocation {
  readonly cwd: string | null;
}

export interface ShellHereDoc {
  readonly body: string;
  readonly expansionText: string | null;
  readonly quoted: boolean;
  readonly stripTabs: boolean;
  readonly tokenIndex: number;
  readonly receiver: readonly string[];
  readonly feedsStdin: boolean;
}

export interface ShellCommandAnalysis {
  readonly command: string;
  readonly cwd: string;
  readonly executableText: string;
  readonly hereDocs: readonly ShellHereDoc[];
  /** Lines swallowed by a heredoc whose delimiter never arrived; non-empty means the parser diverged from the shell. */
  readonly unresolvedHereDocBody: string;
  readonly tokens: readonly string[];
  readonly invocations: readonly AnalyzedShellInvocation[];
  readonly hasBackgroundSeparator: boolean;
  readonly hasNestedCommands: boolean;
  readonly hasOpaqueSyntax: boolean;
  readonly hasShellStdin: boolean;
  readonly shellStdinInputs: readonly { readonly text: string; readonly script: string | null }[];
  readonly hasXargsShell: boolean;
  readonly isRawPatchPayload: boolean;
}

export interface HereDocMarker {
  marker: string;
  quoted: boolean;
  stripTabs: boolean;
  offset: number;
}

export interface HereDocScan {
  records: ShellHereDoc[];
  executableText: string;
  /** Lines swallowed by a heredoc that never met its delimiter; empty when every heredoc terminated. */
  unresolvedBody: string;
}

export interface ShellEvalDetails {
  command: string;
}

export {
  SHELL_LITERAL_PREFIX,
  shellValue,
  PACKAGE_MANAGER_NAMES,
  GIT_GLOBAL_VALUE_OPTIONS,
  GIT_GLOBAL_VALUE_OPTION_PREFIXES,
  GIT_GLOBAL_FLAG_OPTIONS,
  WRANGLER_GLOBAL_VALUE_OPTIONS,
  commandIsRawPatchPayload,
  shellCommandName,
  skipLeadingOptions,
  packageManagerScriptIndex,
  isVariableExpandedExecutable,
  analyzeShellCommand,
} from "../ci/pharos-hook-fast.mjs";
