#!/usr/bin/env node
// @ts-check
// Shared by the plain-Node enforcement CLI and the TypeScript change contract.
// Keep the runtime dependency graph limited to builtins and plain ESM.
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { assertCliUsage, parseStrictCliArgs, runDirectCli, writeCliHelpIfRequested } from "../lib/cli-args.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const REAL_REPO_ROOT = (() => {
  try {
    return realpathSync(REPO_ROOT);
  } catch {
    return REPO_ROOT;
  }
})();
/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isHookObject(value) {
  return value != null && Object.getPrototypeOf(value) === Object.prototype;
}

/** @typedef {import("../lib/shell-command-analysis.ts").ShellInvocation} ShellInvocation */
/** @typedef {import("../lib/shell-command-analysis.ts").AnalyzedShellInvocation} AnalyzedShellInvocation */
/** @typedef {import("../lib/shell-command-analysis.ts").ShellHereDoc} ShellHereDoc */
/** @typedef {import("../lib/shell-command-analysis.ts").ShellCommandAnalysis} ShellCommandAnalysis */
/** @typedef {import("../lib/shell-command-analysis.ts").HereDocMarker} HereDocMarker */
/** @typedef {import("../lib/shell-command-analysis.ts").HereDocScan} HereDocScan */
/** @typedef {import("../lib/shell-command-analysis.ts").ShellEvalDetails} ShellEvalDetails */

const OPAQUE_SHELL_CONSTRUCT_RE = [/\$\(/, /`/, /\beval\b/i, /\b(?:sh|bash|zsh)\s+(?:-[^\s;&|]*c[^\s;&|]*|--command)(?=\s|$)/i];

const SHELL_CONTROL_TOKENS = new Set([";", "&&", "||", "|", "&", "\n", "(", ")"]);
const SHELL_PREFIX_TOKENS = new Set(["if", "then", "elif", "else", "do", "while", "until", "!", "{", "}"]);
export const SHELL_LITERAL_PREFIX = "\0";
/** @param {string} value */
export const shellValue = (value) => value.startsWith(SHELL_LITERAL_PREFIX) ? value.slice(1) : value;
const ENV_VALUE_OPTIONS = new Set(["-C", "--chdir", "-S", "--split-string", "-u", "--unset"]);
const NPX_VALUE_OPTIONS = new Set(["-c", "--call", "-p", "--package", "--cache", "--shell", "--userconfig"]);
export const PACKAGE_MANAGER_NAMES = new Set(["bun", "npm", "pnpm", "yarn"]);
const PACKAGE_MANAGER_EXEC_COMMANDS = new Set(["dlx", "exec", "x"]);
const PACKAGE_MANAGER_GLOBAL_VALUE_OPTIONS = new Set(["-C", "-w", "--prefix", "--workspace"]);
const PACKAGE_MANAGER_GLOBAL_FLAG_OPTIONS = new Set(["-s", "--silent"]);
const PACKAGE_MANAGER_WRAPPER_VALUE_OPTIONS = new Set([
  ...NPX_VALUE_OPTIONS,
  ...PACKAGE_MANAGER_GLOBAL_VALUE_OPTIONS,
]);
const NICE_VALUE_OPTIONS = new Set(["-n", "--adjustment"]);
const TIME_VALUE_OPTIONS = new Set(["-f", "--format", "-o", "--output"]);
const SHELL_EVAL_COMMANDS = new Set(["bash", "dash", "fish", "sh", "zsh"]);
export const GIT_GLOBAL_VALUE_OPTIONS = new Set([
  "-C",
  "-c",
  "--config-env",
  "--exec-path",
  "--git-dir",
  "--namespace",
  "--super-prefix",
  "--work-tree",
]);
export const GIT_GLOBAL_VALUE_OPTION_PREFIXES = [...GIT_GLOBAL_VALUE_OPTIONS].map((option) => `${option}=`);
export const GIT_GLOBAL_FLAG_OPTIONS = new Set([
  "--bare",
  "--help",
  "--html-path",
  "--info-path",
  "--literal-pathspecs",
  "--man-path",
  "--no-optional-locks",
  "--no-pager",
  "--no-replace-objects",
  "--paginate",
  "--version",
]);
export const WRANGLER_GLOBAL_VALUE_OPTIONS = new Set(["-c", "--config", "-e", "--env", "--cwd"]);
/** @param {unknown} command @returns {boolean} */
export function commandIsRawPatchPayload(command) {
  return String(command ?? "")
    .trimStart()
    .startsWith("*** Begin Patch");
}

/** Heredoc expansion treats quote characters as data; executable text honors single quotes. */
/** @param {string} text @returns {string} */
function removeShellContinuations(text, initialQuote = "", heredocExpansion = false) {
  let result = "";
  let quote = initialQuote;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === "\\" && quote !== "'") {
      if (text[index + 1] === "\n") {
        index += 1;
        continue;
      }
      result += char;
      if (index + 1 < text.length) result += text[++index];
      continue;
    }
    if (quote) {
      if (char === quote) quote = "";
    } else if (!heredocExpansion && (char === "'" || char === '"')) {
      quote = char;
    }
    result += char;
  }
  return result;
}

const INPUT_REDIRECTION_RE = /^\d*(?:<<<-|<<-|<<<|<<|<&|<)$/;

/**
 * Recognizes heredoc delimiters only where the shell itself would start one:
 * outside quotes, comments, and backslash escapes, and never for `<<<`
 * here-strings. Lexical `<<MARKER` text in a comment or quoted argument must
 * not queue a delimiter, because the shell will still execute the commands
 * after the real heredoc ends. A delimiter that never terminates by end of
 * input is reported through `unresolvedBody` instead of silently dropping the
 * swallowed lines, so callers fail closed on any command hidden there.
 */
/** @param {unknown} command @returns {HereDocScan} */
function scanHereDocs(command) {
  const lines = String(command ?? "").split(/\r?\n/g);
  /** @type {ShellHereDoc[]} */
  const records = [];
  /** @type {string[]} */
  const kept = [];
  /** @type {Array<HereDocMarker & { lines: string[]; tokenIndex: number }>} */
  const pending = [];
  let quote = "";

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    let line = lines[lineIndex];
    const active = pending[0];
    if (active) {
      const bodyLines = [line];
      let delimiterLine = active.stripTabs ? line.replace(/^\t+/, "") : line;
      while (!active.quoted && lineIndex + 1 < lines.length &&
          (delimiterLine.match(/\\+$/)?.[0].length ?? 0) % 2 === 1) {
        line = lines[++lineIndex];
        bodyLines.push(line);
        delimiterLine = delimiterLine.slice(0, -1) + (active.stripTabs ? line.replace(/^\t+/, "") : line);
      }
      if (delimiterLine === active.marker) {
        records.push({
          body: active.lines.join("\n"), quoted: active.quoted, stripTabs: active.stripTabs,
          expansionText: active.quoted ? null : removeShellContinuations(active.lines.join("\n"), "", true),
          tokenIndex: active.tokenIndex, receiver: [], feedsStdin: false,
        });
        pending.shift();
        quote = "";
      } else {
        active.lines.push(...bodyLines);
      }
      continue;
    }

    // Join executable logical lines before finding markers; heredoc bodies above stay literal.
    while (lineIndex + 1 < lines.length && !removeShellContinuations(`${line}\n`, quote).endsWith("\n")) {
      line += `\n${lines[++lineIndex]}`;
    }
    line = removeShellContinuations(line, quote);
    const prefix = kept.length === 0 ? "" : `${kept.join("\n")}\n`;
    kept.push(line);
    const scanned = scanHereDocMarkers(line, quote);
    quote = scanned.quote;
    for (const marker of scanned.markers) {
      pending.push({ ...marker, lines: [], tokenIndex: tokenizeShell(prefix + line.slice(0, marker.offset)).length });
    }
  }
  const active = pending[0];
  if (active) {
    records.push({
      body: active.lines.join("\n"), quoted: active.quoted, stripTabs: active.stripTabs,
      expansionText: active.quoted ? null : removeShellContinuations(active.lines.join("\n"), "", true),
      tokenIndex: active.tokenIndex, receiver: [], feedsStdin: false,
    });
  }
  const tokens = tokenizeShell(kept.join("\n"));
  const associated = records.map((record) => {
    let start = record.tokenIndex;
    while (start > 0 && !isShellControlToken(tokens[start - 1])) start -= 1;
    let end = record.tokenIndex;
    while (end < tokens.length && !isShellControlToken(tokens[end])) end += 1;
    let lastStdin = -1;
    for (let index = start; index < end; index += 1) {
      if (INPUT_REDIRECTION_RE.test(tokens[index]) && !/^[1-9]\d*</.test(tokens[index])) lastStdin = index;
    }
    return { ...record, receiver: tokens.slice(start, end), feedsStdin: lastStdin === record.tokenIndex };
  });

  return {
    records: associated,
    executableText: kept.join("\n"),
    unresolvedBody: active ? active.lines.join("\n") : "",
  };
}

/** @param {string} line @param {string} carriedQuote @returns {{ markers: HereDocMarker[]; quote: string }} */
function scanHereDocMarkers(line, carriedQuote) {
  /** @type {HereDocMarker[]} */
  const markers = [];
  let quote = carriedQuote;
  let word = false;

  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quote) {
      if (char === "\\" && quote === "\"") {
        index += 1;
      } else if (char === quote) {
        quote = "";
      }
      continue;
    }
    if (char === "\\") {
      index += 1;
      word = true;
      continue;
    }
    if (char === "'" || char === "\"") {
      quote = char;
      word = true;
      continue;
    }
    if (char === "#" && !word) break;
    if (char === "<" && line[index + 1] === "<") {
      let offset = index;
      while (offset > 0 && /\d/.test(line[offset - 1])) offset -= 1;
      if (offset > 0 && !/[\s;()&|]/.test(line[offset - 1])) offset = index;
      const stripTabs = line[index + 2] === "-";
      let cursor = index + 2;
      if (line[cursor] === "<" || line[cursor] === "=") {
        word = true;
        index = cursor;
        continue;
      }
      if (line[cursor] === "-") cursor += 1;
      while (line[cursor] === " " || line[cursor] === "\t") cursor += 1;
      let quoted = false;
      let marker = "";
      let delimiterQuote = "";
      while (cursor < line.length) {
        const delimiterChar = line[cursor];
        if (!delimiterQuote && /[\s;<>&|()]/.test(delimiterChar)) break;
        if (delimiterChar === "\\" && delimiterQuote !== "'") {
          quoted = true;
          if (cursor + 1 < line.length) marker += line[++cursor];
        } else if (delimiterQuote) {
          if (delimiterChar === delimiterQuote) delimiterQuote = "";
          else marker += delimiterChar;
        } else if (delimiterChar === "'" || delimiterChar === '"') {
          quoted = true;
          delimiterQuote = delimiterChar;
        } else {
          marker += delimiterChar;
        }
        cursor += 1;
      }
      if (marker) markers.push({ marker, quoted, stripTabs, offset });
      index = cursor - 1;
      word = false;
      continue;
    }
    word = !/[\s;()&|]/.test(char);
  }

  return { markers, quote };
}

/** @param {unknown} command @returns {string[]} */
function tokenizeShell(command) {
  /** @type {string[]} */
  const tokens = [];
  let token = "";
  let quote = "";
  let escaping = false;
  let literalToken = false;
  const text = removeShellContinuations(String(command ?? ""));

  const pushToken = () => {
    if (token) {
      tokens.push(literalToken && (SHELL_PREFIX_TOKENS.has(token) || SHELL_CONTROL_TOKENS.has(token) || /^[<>]/.test(token))
        ? SHELL_LITERAL_PREFIX + token : token);
      token = "";
      literalToken = false;
    }
  };

  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];

    if (escaping) {
      token += char;
      escaping = false;
      continue;
    }

    if (char === "\\" && quote !== "'") {
      literalToken = true;
      escaping = true;
      continue;
    }

    if (quote) {
      if (char === quote) {
        quote = "";
      } else {
        token += char;
      }
      continue;
    }

    if (char === "'" || char === '"') {
      quote = char;
      literalToken = true;
      continue;
    }

    if (char === "\n") {
      pushToken();
      tokens.push("\n");
      continue;
    }

    if (/\s/.test(char)) {
      pushToken();
      continue;
    }

    if ((char === "&" && text[i + 1] === "&") || (char === "|" && text[i + 1] === "|")) {
      pushToken();
      tokens.push(`${char}${char}`);
      i += 1;
      continue;
    }

    if (char === "#" && !token) {
      while (i < text.length && text[i] !== "\n") i += 1;
      pushToken();
      tokens.push("\n");
      continue;
    }

    if (char === "&" && text[i + 1] === ">") {
      pushToken();
      if (text[i + 2] === ">") {
        tokens.push("&>>");
        i += 2;
      } else {
        tokens.push("&>");
        i += 1;
      }
      continue;
    }

    if (char === "&" || char === "|" || char === ";" || char === "(" || char === ")") {
      pushToken();
      tokens.push(char);
      continue;
    }

    if (char === "<") {
      const fd = /^\d+$/.test(token) ? token : "";
      if (fd) token = "";
      pushToken();
      let operator = "<";
      if (text[i + 1] === "<") {
        operator += text[++i];
        if (text[i + 1] === "-" || text[i + 1] === "<") operator += text[++i];
      } else if (text[i + 1] === "&") {
        operator += text[++i];
      }
      tokens.push(fd + operator);
      continue;
    }

    if (char === ">") {
      pushToken();
      if (text[i + 1] === "|") {
        tokens.push(">|");
        i += 1;
      } else if (text[i + 1] === ">") {
        tokens.push(">>");
        i += 1;
      } else if (text[i + 1] === "&") {
        tokens.push(">&");
        i += 1;
      } else {
        tokens.push(">");
      }
      continue;
    }

    token += char;
  }

  pushToken();
  return tokens;
}

/** @param {unknown} token @returns {string} */
export function shellCommandName(token) {
  return (
    String(token ?? "")
      .replace(/\\/g, "/")
      .split("/")
      .pop()
      ?.replace(/\.(?:cmd|exe)$/i, "") ?? ""
  );
}

/** @param {unknown} token @returns {boolean} */
function isShellControlToken(token) {
  return typeof token === "string" && SHELL_CONTROL_TOKENS.has(token);
}

/** @param {unknown} token @returns {boolean} */
function isEnvAssignment(token) {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(String(token ?? ""));
}

/** @param {readonly string[]} tokens @param {number} startIndex @param {ReadonlySet<string>} [valueOptions] @returns {number} */
export function skipLeadingOptions(
  tokens,
  startIndex,
  valueOptions = new Set(),
) {
  let index = startIndex;
  while (index < tokens.length && !isShellControlToken(tokens[index]) && tokens[index]?.startsWith("-")) {
    const option = tokens[index].split("=")[0];
    index += 1;
    if (!tokens[index - 1].includes("=") && valueOptions.has(option)) {
      index += 1;
    }
  }
  return index;
}

/** @param {readonly string[]} tokens @param {number} startIndex @returns {number} */
function skipPackageManagerGlobalOptions(tokens, startIndex) {
  let index = startIndex;
  while (index < tokens.length && !isShellControlToken(tokens[index])) {
    const token = tokens[index];
    if (!token?.startsWith("-")) break;
    if (token === "--") return index + 1;

    const option = token.split("=", 1)[0];
    const isValueOption = PACKAGE_MANAGER_GLOBAL_VALUE_OPTIONS.has(option);
    const isFlagOption = PACKAGE_MANAGER_GLOBAL_FLAG_OPTIONS.has(option);
    if (!isValueOption && !isFlagOption) break;

    index += 1;
    if (!token.includes("=") && isValueOption) {
      index += 1;
    }
  }
  return index;
}

/** @param {readonly string[]} tokens @returns {number} */
function packageManagerSubcommandIndex(tokens) {
  return skipPackageManagerGlobalOptions(tokens, 1);
}

/** @param {readonly string[]} tokens @param {string} name @returns {number | null} */
export function packageManagerScriptIndex(tokens, name) {
  if (!PACKAGE_MANAGER_NAMES.has(name)) return null;

  const commandIndex = packageManagerSubcommandIndex(tokens);
  const command = tokens[commandIndex];
  if (!command || isShellControlToken(command)) return null;

  if (command === "run") {
    return skipLeadingOptions(tokens, commandIndex + 1, PACKAGE_MANAGER_GLOBAL_VALUE_OPTIONS);
  }

  if (command === "workspace") {
    let scriptIndex = skipLeadingOptions(tokens, commandIndex + 1, PACKAGE_MANAGER_GLOBAL_VALUE_OPTIONS);
    if (scriptIndex >= tokens.length || isShellControlToken(tokens[scriptIndex])) return null;
    scriptIndex += 1;
    if (tokens[scriptIndex] === "run") {
      scriptIndex = skipLeadingOptions(tokens, scriptIndex + 1, PACKAGE_MANAGER_GLOBAL_VALUE_OPTIONS);
    }
    return scriptIndex;
  }

  return commandIndex;
}

/** @param {readonly string[]} tokens @returns {number | null} */
function packageManagerWrapperExecutableIndex(tokens) {
  const name = shellCommandName(tokens[0]);
  if (!PACKAGE_MANAGER_NAMES.has(name)) return null;

  const commandIndex = packageManagerSubcommandIndex(tokens);
  if (!PACKAGE_MANAGER_EXEC_COMMANDS.has(tokens[commandIndex] ?? "")) return null;

  return skipLeadingOptions(tokens, commandIndex + 1, PACKAGE_MANAGER_WRAPPER_VALUE_OPTIONS);
}

/** @param {unknown} token @returns {boolean} */
export function isVariableExpandedExecutable(token) {
  return /\$(?:\{[^}]*\}|[A-Za-z_][A-Za-z0-9_]*|[?@*])/.test(String(token ?? ""));
}

/** @param {readonly string[]} tokens @param {number} startIndex @returns {number | null} */
function resolveExecutableIndex(tokens, startIndex, depth = 0) {
  if (depth > 4 || startIndex >= tokens.length || isShellControlToken(tokens[startIndex])) {
    return null;
  }

  const name = shellCommandName(tokens[startIndex]);
  if (name === "env") {
    let index = skipLeadingOptions(tokens, startIndex + 1, ENV_VALUE_OPTIONS);
    while (index < tokens.length && isEnvAssignment(tokens[index])) {
      index += 1;
    }
    return resolveExecutableIndex(tokens, index, depth + 1);
  }

  if (name === "npx" || name === "bunx") {
    const index = skipLeadingOptions(tokens, startIndex + 1, NPX_VALUE_OPTIONS);
    return index < tokens.length && !isShellControlToken(tokens[index]) ? index : startIndex;
  }

  if (PACKAGE_MANAGER_NAMES.has(name)) {
    const relativeTokens = tokens.slice(startIndex);
    const index = packageManagerWrapperExecutableIndex(relativeTokens);
    if (index === null) return startIndex;
    const resolvedIndex = startIndex + index;
    return resolvedIndex < tokens.length && !isShellControlToken(tokens[resolvedIndex]) ? resolvedIndex : startIndex;
  }

  if (name === "sudo" || name === "command" || name === "exec") {
    const index = skipLeadingOptions(tokens, startIndex + 1);
    return resolveExecutableIndex(tokens, index, depth + 1);
  }

  if (name === "nice") {
    const index = skipLeadingOptions(tokens, startIndex + 1, NICE_VALUE_OPTIONS);
    return resolveExecutableIndex(tokens, index, depth + 1);
  }

  if (name === "nohup") {
    const index = skipLeadingOptions(tokens, startIndex + 1);
    return resolveExecutableIndex(tokens, index, depth + 1);
  }

  if (name === "time") {
    const index = skipLeadingOptions(tokens, startIndex + 1, TIME_VALUE_OPTIONS);
    return resolveExecutableIndex(tokens, index, depth + 1);
  }

  return startIndex;
}

/** @param {readonly string[]} tokens @param {number} startIndex @param {number} resolvedIndex @returns {boolean} */
function isPackageRunnerPrefix(tokens, startIndex, resolvedIndex) {
  for (let index = startIndex; index < resolvedIndex; index += 1) {
    const name = shellCommandName(tokens[index]);
    if (name === "npx" || name === "bunx") return true;
    if (PACKAGE_MANAGER_EXEC_COMMANDS.has(tokens[index])) return true;
  }
  return false;
}

/** @param {readonly string[]} tokens @returns {ShellEvalDetails | null} */
function getShellEvalDetails(tokens) {
  if (!SHELL_EVAL_COMMANDS.has(shellCommandName(tokens[0]))) return null;

  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token !== "-c" && token !== "--command" && !(/^-[A-Za-z]+$/.test(token) && token.includes("c"))) {
      continue;
    }

    const commandIndex = index + 1;
    const argument0Index = commandIndex + 1;
    const command = tokens[commandIndex] ?? "";
    const positionalArguments = tokens.slice(argument0Index + 1);
    const joinedPositionalArguments = positionalArguments.join(" ");
    return {
      command: command
        .replace(/"\$(?:@|\*)"|"\$\{[@*]\}"/g, joinedPositionalArguments)
        .replace(/\$(?:@|\*)|\$\{[@*]\}/g, joinedPositionalArguments)
        .replace(
          /\$(\d)|\$\{(\d)\}/g,
          (_match, shortIndex, bracedIndex) => {
            const position = Number(shortIndex ?? bracedIndex) - 1;
            return position >= 0 ? tokens[argument0Index + position + 1] ?? "" : "";
          },
        ),
    };
  }

  return null;
}

/** @param {readonly string[]} tokens @returns {string} */
function getShellEvalArgument(tokens) {
  return getShellEvalDetails(tokens)?.command ?? "";
}

/** @param {unknown} command @returns {string[]} */
function getNestedShellCommands(command) {
  const text = removeShellContinuations(String(command ?? ""));
  /** @type {string[]} */
  const commands = [];
  let quote = "";
  let escaping = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];

    if (escaping) {
      escaping = false;
      continue;
    }

    if (char === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }

    if (quote === "'") {
      if (char === "'") quote = "";
      continue;
    }

    if (quote === '"') {
      if (char === '"') {
        quote = "";
      } else if (char === "$" && text[index + 1] === "(") {
        const nested = readCommandSubstitution(text, index);
        if (nested) {
          commands.push(nested.command);
          index = nested.endIndex;
        }
      } else if (char === "`") {
        const nested = readBacktickCommand(text, index);
        if (nested) {
          commands.push(nested.command);
          index = nested.endIndex;
        }
      }
      continue;
    }

    if (char === "#" && (index === 0 || /\s/.test(text[index - 1]))) {
      while (index < text.length && text[index] !== "\n") index += 1;
      continue;
    }
    if (char === "'") {
      quote = "'";
      continue;
    }
    if (char === '"') {
      quote = '"';
      continue;
    }
    if (char === "$" && text[index + 1] === "(") {
      const nested = readCommandSubstitution(text, index);
      if (nested) {
        commands.push(nested.command);
        index = nested.endIndex;
      }
      continue;
    }
    if (char === "`") {
      const nested = readBacktickCommand(text, index);
      if (nested) {
        commands.push(nested.command);
        index = nested.endIndex;
      }
    }
  }

  return commands;
}

/** @param {string} text @param {number} startIndex @returns {{ command: string; endIndex: number } | null} */
function readCommandSubstitution(text, startIndex) {
  let depth = 1;
  let quote = "";
  let escaping = false;

  for (let index = startIndex + 2; index < text.length; index += 1) {
    const char = text[index];

    if (escaping) {
      escaping = false;
      continue;
    }
    if (char === "\\" && quote !== "'") {
      escaping = true;
      continue;
    }
    if (quote) {
      if (char === quote) quote = "";
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === "$" && text[index + 1] === "(") {
      depth += 1;
      index += 1;
      continue;
    }
    if (char === ")") {
      depth -= 1;
      if (depth === 0) {
        return { command: text.slice(startIndex + 2, index), endIndex: index };
      }
    }
  }

  return null;
}

/** @param {string} text @param {number} startIndex @returns {{ command: string; endIndex: number } | null} */
function readBacktickCommand(text, startIndex) {
  let escaping = false;
  for (let index = startIndex + 1; index < text.length; index += 1) {
    const char = text[index];
    if (escaping) {
      escaping = false;
      continue;
    }
    if (char === "\\") {
      escaping = true;
      continue;
    }
    if (char === "`") {
      return { command: text.slice(startIndex + 1, index), endIndex: index };
    }
  }
  return null;
}

/** @param {ShellInvocation} invocation @returns {string[]} */
function getInvocationNestedShellCommands(invocation) {
  /** @type {string[]} */
  const nestedCommands = [];
  const shellEval = getShellEvalArgument(invocation.tokens);
  if (shellEval) nestedCommands.push(shellEval);

  if (invocation.name === "eval") {
    const evalTokens = invocation.tokens.slice(1).filter((token) => token !== "--");
    if (evalTokens.length > 0) nestedCommands.push(evalTokens.join(" "));
  }

  if (invocation.name === "xargs") {
    for (let index = 1; index < invocation.tokens.length; index += 1) {
      if (!SHELL_EVAL_COMMANDS.has(shellCommandName(invocation.tokens[index]))) continue;
      const shellTokens = invocation.tokens.slice(index);
      const shellEval = getShellEvalArgument(shellTokens);
      if (shellEval) nestedCommands.push(shellEval);
      break;
    }
  }

  return nestedCommands;
}

/** @param {readonly string[]} tokens @returns {string | null} */
function getStaticStdinScript(tokens) {
  const executableIndex = resolveExecutableIndex(tokens, 0);
  if (executableIndex === null) return null;
  const name = shellCommandName(tokens[executableIndex]);
  const args = tokens.slice(executableIndex + 1).map(shellValue);
  // Expansion and option-dependent producers are opaque, not literal scripts.
  if (args.some((arg) => /[$`]/.test(arg))) return null;
  if (name === "echo") {
    if (args[0]?.startsWith("-") || args.some((arg) => arg.includes("\\"))) return null;
    return `${args.join(" ")}\n`;
  }
  if (name !== "printf" || args.length === 0) return null;
  const format = args[0];
  const values = args.slice(1);
  if (format.startsWith("-") || format.replace(/%%|%s/g, "").includes("%") ||
      format.replace(/\\[ntr\\]/g, "").includes("\\")) return null;
  const conversions = [...format.matchAll(/%%|%s/g)].filter(([match]) => match === "%s").length;
  if (conversions === 0 && values.length > 0) return null;
  const escapes = { n: "\n", t: "\t", r: "\r", "\\": "\\" };
  const decodedFormat = format.replace(/\\([ntr\\])/g, (_match, /** @type {keyof typeof escapes} */ char) =>
    escapes[char]);
  let script = "";
  let cursor = 0;
  do {
    script += decodedFormat.replace(/%%|%s/g, (match) =>
      match === "%%" ? "%" : values[cursor++] ?? "");
  } while (conversions > 0 && cursor < values.length);
  return script;
}

const OUTPUT_REDIRECTION_TOKENS = new Set([">", ">>", ">|", ">&", "&>", "&>>"]);

/** A script filename or -c consumes stdin as data, not as a shell program. */
/** @param {readonly string[]} tokens @returns {boolean} */
function shellReadsStdin(tokens) {
  const args = tokens.filter((token, index) =>
    !INPUT_REDIRECTION_RE.test(token) && !OUTPUT_REDIRECTION_TOKENS.has(token) &&
    !(index > 0 && (INPUT_REDIRECTION_RE.test(tokens[index - 1]) || OUTPUT_REDIRECTION_TOKENS.has(tokens[index - 1]))) &&
    !(/^\d+$/.test(token) && OUTPUT_REDIRECTION_TOKENS.has(tokens[index + 1])));
  let start = 0;
  while (isEnvAssignment(args[start]) || SHELL_PREFIX_TOKENS.has(args[start])) start += 1;
  const executableIndex = resolveExecutableIndex(args, start);
  if (executableIndex === null || !SHELL_EVAL_COMMANDS.has(shellCommandName(args[executableIndex]))) return false;
  let stdin = false;
  for (let index = executableIndex + 1; index < args.length; index += 1) {
    const arg = shellValue(args[index]);
    if (arg === "--command" || /^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) return false;
    if (arg === "--") return stdin || index + 1 === args.length || args[index + 1] === "-";
    if (arg === "-") return true;
    if (!arg.startsWith("-")) return stdin;
    if (/^-[A-Za-z]*s[A-Za-z]*$/.test(arg)) stdin = true;
    if (["-o", "-O", "--rcfile", "--init-file"].includes(arg)) index += 1;
  }
  return true;
}

/** @param {unknown} command @param {readonly string[]} [pretokenized] @param {{ hasNestedCommands: boolean; shellStdinInputs: Array<{ text: string; script: string | null }>; }} [state] @param {HereDocScan} [suppliedHereDocs] @returns {ShellInvocation[]} */
function getShellCommandInvocations(
  command,
  depth = 0,
  pretokenized,
  state = { hasNestedCommands: false, shellStdinInputs: [] },
  suppliedHereDocs,
) {
  const hereDocs = suppliedHereDocs ?? scanHereDocs(command);
  const executableText = commandIsRawPatchPayload(command) ? "" : hereDocs.executableText;
  const tokens = pretokenized ?? tokenizeShell(executableText);
  /** @type {ShellInvocation[]} */
  const invocations = [];
  let atCommandStart = true;
  let pipelineStart = 0;

  for (let index = 0; index < tokens.length; index += 1) {
    const shellToken = tokens[index];
    if (isShellControlToken(shellToken)) {
      if (shellToken === "|") {
        const consumerEnd = tokens.findIndex((token, next) => next > index && isShellControlToken(token));
        if (shellReadsStdin(tokens.slice(index + 1, consumerEnd === -1 ? tokens.length : consumerEnd))) {
          const producerTokens = tokens.slice(pipelineStart, index);
          state.shellStdinInputs.push({
            text: producerTokens.map(shellValue).join(" "),
            script: producerTokens.some(isShellControlToken) ? null : getStaticStdinScript(producerTokens),
          });
        }
      } else {
        pipelineStart = index + 1;
      }
      atCommandStart = true;
      continue;
    }

    if (!atCommandStart) continue;
    if (INPUT_REDIRECTION_RE.test(shellToken)) {
      index += 1;
      continue;
    }
    if (isEnvAssignment(shellToken)) continue;
    if (SHELL_PREFIX_TOKENS.has(shellToken)) continue;

    const resolvedIndex = resolveExecutableIndex(tokens, index);
    if (resolvedIndex !== null) {
      const endIndex = tokens.findIndex(
        (candidate, candidateIndex) => candidateIndex > resolvedIndex && isShellControlToken(candidate),
      );
      const invocationTokens = tokens.slice(resolvedIndex, endIndex === -1 ? tokens.length : endIndex);
      // A package-runner specifier keeps its `@<range>` suffix; policies classify the package it resolves to.
      const packageSpec = isPackageRunnerPrefix(tokens, index, resolvedIndex)
        ? shellCommandName(tokens[resolvedIndex])
        : null;
      invocations.push({
        name: packageSpec === null
          ? shellCommandName(tokens[resolvedIndex])
          : /^([^@][^@]*)@[^@]*$/.exec(packageSpec)?.[1] ?? packageSpec,
        tokens: invocationTokens,
        ...(packageSpec === null ? {} : { packageSpec }),
      });

      const invocationNestedCommands = getInvocationNestedShellCommands(invocations[invocations.length - 1]);
      if (invocationNestedCommands.length > 0) state.hasNestedCommands = true;
      if (depth < 3) {
        for (const nestedCommand of invocationNestedCommands) {
          invocations.push(...getShellCommandInvocations(nestedCommand, depth + 1, undefined, state));
        }
      }
    }

    atCommandStart = false;
  }

  const nestedCommands = getNestedShellCommands(executableText);
  if (nestedCommands.length > 0) state.hasNestedCommands = true;
  if (depth < 3) {
    for (const nestedCommand of nestedCommands) {
      invocations.push(...getShellCommandInvocations(nestedCommand, depth + 1, undefined, state));
    }
  }

  if (!commandIsRawPatchPayload(command)) {
    for (const hereDoc of hereDocs.records) {
      if (!hereDoc.feedsStdin || !shellReadsStdin(hereDoc.receiver)) continue;
      const script = hereDoc.stripTabs ? hereDoc.body.replace(/^\t+/gm, "") : hereDoc.body;
      state.hasNestedCommands = true;
      state.shellStdinInputs.push({ text: script, script });
      if (depth < 3) {
        invocations.push(...getShellCommandInvocations(script, depth + 1, undefined, state));
      }
    }
  }

  return invocations;
}

/** @param {readonly ShellInvocation[]} invocations @param {readonly string[]} tokens @param {string} cwd @param {boolean} hasNestedCommands @returns {Array<string | null>} */
function invocationWorkingDirectories(
  invocations,
  tokens,
  cwd,
  hasNestedCommands,
) {
  const hasComplexControlFlow = tokens.some((token) =>
    ["(", ")", "{", "}", ";", "\n", "||", "|", "&", "if", "then", "else", "do"].includes(token));
  const hasEnvChdir = tokens.some((token) => shellCommandName(token) === "env")
    && tokens.some((token) => token.startsWith("-C") || token.startsWith("--chdir"));
  /** @type {Array<string | null>} */
  const directories = [];
  let workingDirectory = cwd;
  let priorCd = false;
  let invalidCd = false;

  for (const invocation of invocations) {
    directories.push(hasEnvChdir || invalidCd || (priorCd && (hasComplexControlFlow || hasNestedCommands))
      ? null
      : workingDirectory);
    if (invocation.name !== "cd") continue;
    priorCd = true;
    const destination = shellValue(invocation.tokens[1] ?? "");
    if (invocation.tokens.length !== 2 || !destination || destination.startsWith("-") || /[$~`]/.test(destination)) {
      invalidCd = true;
      continue;
    }
    workingDirectory = resolve(workingDirectory, destination);
  }
  return directories;
}

/** @param {string} command @param {string} cwd @returns {ShellCommandAnalysis} */
export function analyzeShellCommand(command, cwd) {
  const commandText = command;
  const hereDocs = scanHereDocs(commandText);
  const isRawPatchPayload = commandIsRawPatchPayload(commandText);
  const executableText = isRawPatchPayload ? "" : hereDocs.executableText;
  const tokens = tokenizeShell(executableText);
  const traversalState = { hasNestedCommands: false, shellStdinInputs: [] };
  const invocations = getShellCommandInvocations(commandText, 0, tokens, traversalState, hereDocs);
  const hasNestedCommands = traversalState.hasNestedCommands;
  const directories = invocationWorkingDirectories(invocations, tokens, cwd, hasNestedCommands);
  const analyzedInvocations = invocations.map((invocation, index) => Object.freeze({
    ...invocation,
    tokens: Object.freeze([...invocation.tokens]),
    cwd: directories[index] ?? null,
  }));
  return Object.freeze({
    command: commandText,
    cwd,
    executableText,
    hereDocs: Object.freeze(hereDocs.records.map((record) => Object.freeze({
      ...record, receiver: Object.freeze([...record.receiver]),
    }))),
    unresolvedHereDocBody: hereDocs.unresolvedBody,
    tokens: Object.freeze([...tokens]),
    invocations: Object.freeze(analyzedInvocations),
    hasBackgroundSeparator: tokens.some(
      (token, index) => token === "&" && tokens[index - 1] !== ">" && tokens[index - 1] !== ">>" && tokens[index + 1] !== ">",
    ),
    hasNestedCommands,
    hasOpaqueSyntax: OPAQUE_SHELL_CONSTRUCT_RE.some((construct) => construct.test(executableText)),
    hasShellStdin: traversalState.shellStdinInputs.length > 0,
    shellStdinInputs: Object.freeze(traversalState.shellStdinInputs.map((input) => Object.freeze(input))),
    hasXargsShell: tokens.some((token, index) => {
      if (shellCommandName(token) !== "xargs") return false;
      for (let nextIndex = index + 1; nextIndex < tokens.length; nextIndex += 1) {
        const nextToken = tokens[nextIndex];
        if (isShellControlToken(nextToken)) return false;
        if (["sh", "bash", "zsh"].includes(shellCommandName(nextToken))) return true;
      }
      return false;
    }),
    isRawPatchPayload,
  });
}

/** @typedef {import("../lib/change-contract-hooks.ts").UnknownRecord} UnknownRecord */
/** @typedef {import("../lib/change-contract-hooks.ts").HookViolation} HookViolation */
/** @typedef {import("../lib/change-contract-hooks.ts").HookRuleId} HookRuleId */
/** @typedef {import("../lib/change-contract-hooks.ts").CommandOptionValue} CommandOptionValue */
/** @typedef {import("../lib/change-contract-hooks.ts").HookInputResult} HookInputResult */
/** @typedef {import("../lib/change-contract-hooks.ts").HookInputDeps} HookInputDeps */
/** @typedef {import("../lib/change-contract-hooks.ts").HookMode} HookMode */

const SQL_MUTATING_KEYWORDS = new Set([
  "alter",
  "create",
  "delete",
  "drop",
  "insert",
  "replace",
  "truncate",
  "update",
]);
const UNSAFE_MIGRATION_SQL_RE =
  /\b(drop\s+table|drop\s+column|alter\s+table[\s\S]{0,160}\bdrop\b|truncate\b|pragma\s+writable_schema|rename\s+(?:table|column))\b/i;

/** @type {ReadonlyArray<{ label: string; test: (file: string) => boolean }>} */
const PROTECTED_WRITE_RULES = [
  {
    label: "environment files",
    test: (file) => /(^|\/)\.env(?!\.example$)[^/]*(?:\/|$)/.test(file) || file === ".dev.vars" || file === "worker/.dev.vars",
  },
  {
    label: "Git internals",
    test: (file) => /(^|\/)\.git(?:\/|$)/.test(file),
  },
  {
    label: "build outputs",
    test: (file) => /^(?:out|\.next|build|coverage|dist)(?:\/|$)/.test(file),
  },
  {
    label: "Worker build outputs",
    test: (file) => /^(?:worker\/(?:\.next|dist|build|coverage))(?:\/|$)/.test(file),
  },
];

/** @param {unknown} value @returns {string} */
function normalizeLocalPath(value) {
  const raw = String(value ?? "").trim().replaceAll("\\", "/");
  if (!raw) return "";

  const withoutFilePrefix = raw.startsWith("file://") ? raw.slice("file://".length) : raw;
  let normalized = withoutFilePrefix;
  for (const root of new Set([REPO_ROOT.replaceAll("\\", "/"), REAL_REPO_ROOT.replaceAll("\\", "/")])) {
    if (withoutFilePrefix.startsWith(`${root}/`)) {
      normalized = withoutFilePrefix.slice(root.length + 1);
      break;
    }
  }

  return normalized.replace(/^\.\//, "");
}

/** @param {UnknownRecord} hookInput @returns {string} */
function getHookWorkingDirectory(hookInput) {
  const input = getToolInput(hookInput);
  const sessionCwd = typeof hookInput.cwd === "string" ? resolve(REPO_ROOT, hookInput.cwd) : REPO_ROOT;
  const toolCwd = input.workdir ?? input.cwd;
  return typeof toolCwd === "string" ? resolve(sessionCwd, toolCwd) : sessionCwd;
}

/** @param {string} absolute @returns {string} */
function canonicalizeAbsolutePath(absolute) {
  let ancestor = absolute;
  while (!existsSync(ancestor) && dirname(ancestor) !== ancestor) ancestor = dirname(ancestor);
  try {
    return resolve(realpathSync(ancestor), relative(ancestor, absolute));
  } catch {
    // A missing/inaccessible target still has a lexical identity to check.
    return absolute;
  }
}

/** @param {string} absPath @returns {boolean} */
function isInsideRepoRoot(absPath) {
  for (const root of new Set([REPO_ROOT, REAL_REPO_ROOT])) {
    const rel = relative(root, absPath);
    if (rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))) return true;
  }
  return false;
}

/** @param {unknown} value @param {string} cwd @returns {string[]} */
function policyPaths(value, cwd) {
  const raw = shellValue(String(value ?? "").trim()).replace(/^file:\/\//, "");
  if (!raw) return [];
  const absolute = resolve(cwd, raw);
  const canonical = canonicalizeAbsolutePath(absolute);
  return [...new Set([normalizeLocalPath(absolute), normalizeLocalPath(canonical)])];
}

/** @param {UnknownRecord} [hookInput] @returns {UnknownRecord} */
function getToolInput(hookInput = {}) {
  const candidate = hookInput.tool_input ?? hookInput.toolInput ?? hookInput.input ?? hookInput.arguments;
  return isHookObject(candidate) ? candidate : {};
}

/** @param {UnknownRecord} [hookInput] @returns {string} */
function getCommandFromHookInput(hookInput = {}) {
  const toolInput = getToolInput(hookInput);
  return String(toolInput.command ?? toolInput.cmd ?? hookInput.command ?? hookInput.cmd ?? "");
}

/** @param {unknown} value @returns {unknown[]} */
function collectArrayPaths(value) {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (typeof item === "string") return [item];
    if (!isHookObject(item)) return [];
    return [item.file_path, item.filePath, item.path, item.filename].filter(Boolean);
  });
}

/** @param {unknown} patchText @returns {string[]} */
function extractPatchPaths(patchText) {
  return [...String(patchText ?? "").matchAll(/^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm)].map((match) => match[1]);
}

const OPAQUE_SHELL_VIOLATION_REASON = "opaque shell construct around a guarded command; run it directly";
const UNRESOLVED_SHELL_INDIRECTION_VIOLATION_REASON =
  "unresolved shell indirection around a guarded command";
const GUARDED_SHELL_KEYWORD_RE = [
  /\breset\b.*\s--hard\b/i,
  /\bclean\b.*\s(?:--force\b|-[a-z]*f)/i,
  /\bdeploy\b/i,
  /\b(?:restore|checkout)\b.*\s\.\/?(?:[\s;&|]|$)/i,
  /\bpush\b.*(?:--force\b|\s-[a-z]*f|\s\+)/i,
  /\bpr\b.*\bmerge\b.*(?:--squash|--rebase|\s-[a-z]*[sr])/i,
  /migrations\//i,
];
// eslint-disable-next-line security/detect-unsafe-regex -- bounded shell-keyword recognizer
const D1_EXECUTE_KEYWORD_RE = /\b(?:wrangler\s+)?d1\s+execute\b/i;
const REMOTE_FLAG_RE = /--remote(?:[=;\s&|]|$)/i;

/** @param {readonly string[]} tokens @param {string} name @returns {boolean} */
function packageManagerInvokesDeploy(tokens, name) {
  const scriptIndex = packageManagerScriptIndex(tokens, name);
  if (scriptIndex === null) return false;
  return tokens[scriptIndex] === "deploy";
}

/** @param {ShellInvocation} invocation @returns {boolean} */
function invocationHasProtectedExecutablePath(invocation) {
  const normalizedExecutable = normalizeLocalPath(invocation.tokens[0]);
  if (normalizedExecutable && PROTECTED_WRITE_RULES.some((rule) => rule.test(normalizedExecutable))) return true;
  if (normalizedExecutable.includes("migrations/")) return true;

  if (["node", "python", "python3"].includes(invocation.name)) {
    const scriptPath = normalizeLocalPath(invocation.tokens[1]);
    return Boolean(scriptPath && (scriptPath.includes("migrations/") || PROTECTED_WRITE_RULES.some((rule) => rule.test(scriptPath))));
  }

  return false;
}

/** @param {ShellInvocation} invocation */
function destructiveGitOperation({ name, tokens }) {
  if (invocationHasHelpFlag(tokens)) return null;
  if (name === "gh") {
    const repoOptions = new Set(["-R", "--repo"]);
    const start = skipLeadingOptions(tokens, 1, repoOptions);
    const merge = skipLeadingOptions(tokens, start + 1, repoOptions);
    if (tokens[start] === "pr" && tokens[merge] === "merge" &&
        tokens.slice(start + 1).some((arg) =>
          /^--(?:squash|rebase)(?:=(?:true|t|1))?$/i.test(arg) || /^-(?!R)[a-zA-Z]*[sr]/.test(arg))) {
      return "Use gh pr merge --merge to retain the release history.";
    }
  }
  if (name !== "git") return null;
  const cursor = gitSubcommandCursor(tokens);
  const args = tokens.slice(cursor + 1);
  if (tokens[cursor] === "reset" && args.includes("--hard")) {
    return "Destructive `git reset --hard` is blocked. Preserve existing user/worktree changes.";
  }
  if (tokens[cursor] === "clean" && !args.some((arg) => arg === "--dry-run" || /^-[^-]*n/.test(arg)) &&
      args.some((arg) => arg === "--force" || /^-[^-]*f/.test(arg))) {
    return "Destructive `git clean -f`/`-fd` style cleanup is blocked. Preserve untracked user/worktree changes.";
  }
  if (tokens[cursor] === "checkout" && args.some((arg) => arg === "." || arg === "./")) {
    return "Broad git checkout is blocked. Preserve worktree changes.";
  }
  if (tokens[cursor] === "restore" && args.some((arg) => arg === "." || arg === "./")) {
    const staged = args.some((arg) => arg === "--staged" || /^-[^-]*S/.test(arg));
    const worktree = args.some((arg) => arg === "--worktree" || /^-[^-]*W/.test(arg));
    if (!staged || worktree) return "Broad git restore is blocked. Preserve worktree changes.";
  }
  if (tokens[cursor] === "push" && !args.includes("--dry-run") &&
      args.some((arg) => ["--force", "--force-with-lease", "--force-if-includes"].includes(arg.split("=")[0]) ||
        /^-[^-]*f/.test(arg) || arg.startsWith("+"))) {
    return "Forced git push is blocked. Preserve remote history.";
  }
  return null;
}

/** @param {ShellInvocation} invocation @returns {boolean} */
function isGuardedShellInvocation(invocation) {
  const { name, tokens } = invocation;
  if (destructiveGitOperation(invocation) || invocationHasProtectedExecutablePath(invocation)) return true;

  if (invocationIsWrangler(invocation)) {
    if (invocationHasHelpFlag(tokens) || invocationHasDryRunFlag(tokens)) return false;
    const args = stripWranglerGlobalOptions(tokens.slice(1));
    if (
      args[0] === "deploy" ||
      (args[0] === "versions" && args[1] === "deploy") ||
      (args[0] === "pages" && args[1] === "deploy")
    ) {
      return true;
    }
    if (
      args[0] === "d1" &&
      ((args[1] === "execute" && tokens.some((token) => token === "--remote" || token.startsWith("--remote="))) ||
        (args[1] === "migrations" && args[2] === "apply"))
    ) {
      return true;
    }
  }

  if (PACKAGE_MANAGER_NAMES.has(name) && packageManagerInvokesDeploy(tokens, name)) return true;
  if (name === "deploy") return true;

  return false;
}

/** @param {string} text @returns {boolean} */
function textHasGuardedKeyword(text) {
  const hasRemoteD1Execute = D1_EXECUTE_KEYWORD_RE.test(text) && REMOTE_FLAG_RE.test(text);
  return (
    GUARDED_SHELL_KEYWORD_RE.some((keyword) => keyword.test(text)) ||
    hasRemoteD1Execute ||
    Boolean(findProtectedLiteralPath(text))
  );
}

/** @param {ShellCommandAnalysis} analysis @returns {boolean} */
function commandHasOpaqueGuardedConstruct(analysis, depth = 0) {
  const hasOpaqueHereDocBody = analysis.hereDocs.some(
    ({ expansionText }) => expansionText !== null &&
      (expansionText.includes("$(") || expansionText.includes("`")) && textHasGuardedKeyword(expansionText),
  );
  // An unterminated heredoc means the scanner and the shell disagree about
  // which lines execute; never let that ambiguity hide a guarded command.
  const hasUnresolvedHereDocBody =
    analysis.unresolvedHereDocBody !== "" && textHasGuardedKeyword(analysis.unresolvedHereDocBody);
  const hasGuardedStdinInput = analysis.shellStdinInputs.some((input) => {
    if (input.script === null || depth >= 3) return textHasGuardedKeyword(input.text);
    const scriptAnalysis = analyzeShellCommand(input.script, analysis.cwd);
    return scriptAnalysis.invocations.some(isGuardedShellInvocation) ||
      commandHasUnresolvedShellIndirection(scriptAnalysis) ||
      commandHasOpaqueGuardedConstruct(scriptAnalysis, depth + 1);
  });
  return hasOpaqueHereDocBody || hasUnresolvedHereDocBody || hasGuardedStdinInput || (
    (
      analysis.hasOpaqueSyntax ||
      analysis.hasShellStdin ||
      analysis.hasXargsShell ||
      analysis.hasBackgroundSeparator
    ) &&
    analysis.invocations.some(isGuardedShellInvocation)
  );
}

/** @param {ShellCommandAnalysis} analysis @returns {boolean} */
function commandHasUnresolvedShellIndirection(analysis) {
  return (
    textHasGuardedKeyword(analysis.executableText) &&
    analysis.invocations.some((invocation) => isVariableExpandedExecutable(invocation.name))
  );
}

/** @param {readonly string[]} tokens @returns {string[]} */
function stripWranglerGlobalOptions(tokens) {
  return tokens.slice(skipLeadingOptions(tokens, 0, WRANGLER_GLOBAL_VALUE_OPTIONS));
}

/** @param {ShellInvocation} invocation @returns {boolean} */
function invocationIsWrangler(invocation) {
  if (invocation.name === "wrangler") return true;
  // An unresolved package specifier (alias, remote or variable-expanded) cannot be proven not to be Wrangler.
  const spec = invocation.packageSpec;
  if (spec === undefined || !(/[$`]/.test(spec) || /(?:^|@)(?:npm|git|github|file|https?):/.test(spec))) return false;
  const args = stripWranglerGlobalOptions(invocation.tokens.slice(1));
  return (
    args[0] === "deploy" ||
    args[0] === "d1" ||
    (args[0] === "versions" && args[1] === "deploy") ||
    (args[0] === "pages" && args[1] === "deploy")
  );
}

/** @param {readonly string[]} tokens @returns {boolean} */
function invocationHasHelpFlag(tokens) {
  return tokens.includes("--help") || tokens.includes("-h");
}

/** @param {readonly string[]} tokens @returns {boolean} */
function invocationHasDryRunFlag(tokens) {
  return tokens.includes("--dry-run");
}

/** @param {readonly string[]} tokens @returns {string[]} */
function extractBashWritePaths(tokens) {
  /** @type {string[]} */
  const paths = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === ">&") {
      const target = shellValue(tokens[i + 1] ?? "");
      if (!target || target === "/dev/null" || /^(?:\d+|-)$/.test(target)) continue;
      paths.push(target);
      continue;
    }
    if (token === ">" || token === ">>" || token === ">|" || token === "&>" || token === "&>>") {
      const target = shellValue(tokens[i + 1] ?? "");
      if (!target || target === "/dev/null") continue;
      paths.push(target);
    }
  }
  if (shellCommandName(tokens[0]) === "tee") {
    paths.push(...getCommandOperands(tokens).filter((target) => target !== "/dev/null"));
  }
  return paths;
}

/** @param {readonly string[]} tokens @param {string} optionName @returns {CommandOptionValue} */
function findCommandOptionValue(tokens, optionName) {
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === optionName) {
      return { found: true, value: tokens[index + 1] ?? null };
    }
    if (token?.startsWith(`${optionName}=`)) {
      return { found: true, value: token.slice(optionName.length + 1) };
    }
  }
  return { found: false, value: null };
}

/** @param {readonly string[]} tokens @param {ReadonlySet<string>} [valueOptions] @returns {string[]} */
function getCommandOperands(
  tokens,
  valueOptions = new Set(),
) {
  /** @type {string[]} */
  const operands = [];
  let optionsEnded = false;

  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!optionsEnded && token === "--") {
      optionsEnded = true;
      continue;
    }
    if (!optionsEnded && token?.startsWith("-")) {
      const option = token.split("=", 1)[0];
      if (!token.includes("=") && valueOptions.has(option)) {
        index += 1;
      }
      continue;
    }
    operands.push(shellValue(token));
  }

  return operands;
}

/** @param {readonly string[]} tokens @returns {boolean} */
function hasInPlaceFlag(tokens) {
  return tokens.slice(1).some(
    (token) => token === "--in-place" || token?.startsWith("--in-place=") || /^-[^-]*i/.test(token ?? ""),
  );
}

/** @param {AnalyzedShellInvocation} invocation @returns {string[]} */
function extractCommandWritePaths(invocation) {
  /** @type {string[]} */
  const paths = [];
  const truncateValueOptions = new Set(["-s", "--size"]);

  const { name, tokens } = invocation;
  if (name === "rm" || name === "mv" || name === "touch") {
    for (const path of getCommandOperands(tokens)) {
      // A build reset may remove entire output roots, never their individual files.
      if (name === "rm" && tokens[1] === "-rf" && invocation.cwd === REPO_ROOT &&
          /^(?:\.\/)?(?:out|\.next)\/?$/.test(path) && policyPaths(path, REPO_ROOT).length === 1) continue;
      paths.push(path);
    }
  } else if (name === "cp") {
    const operands = getCommandOperands(tokens);
    if (operands.length > 0) paths.push(operands[operands.length - 1]);
  } else if ((name === "sed" || name === "perl") && hasInPlaceFlag(tokens)) {
    paths.push(...getCommandOperands(tokens));
  } else if (name === "truncate") {
    paths.push(...getCommandOperands(tokens, truncateValueOptions));
  }

  return paths;
}

// Keep whole paths. A word like "build" inside prose or a nested directory
// like docs/out/ is not a root build output.
const PROTECTED_LITERAL_PATH_RE = /(?:^|[\s"'\x60(=,])([^\s"'\x60(),;]+)(?=$|[\s"'\x60),;])/g;

/** @param {string} text @returns {string | null} */
function findProtectedLiteralPath(text) {
  for (const match of text.matchAll(PROTECTED_LITERAL_PATH_RE)) {
    const path = normalizeLocalPath(match[1]);
    const basename = match[1] === text || /^["'\x60]/.test(match[0]);
    if (!basename && !path.includes("/") && !path.startsWith(".")) continue;
    if (path && PROTECTED_WRITE_RULES.some((rule) => rule.test(path))) return path;
  }
  return null;
}

/** @param {ShellInvocation} invocation @returns {boolean} */
function isInlineScriptInvocation(invocation) {
  if (!new Set(["node", "python", "python3"]).has(invocation.name)) return false;
  return invocation.tokens.slice(1).some(
    (token) => token === "-c" || token === "--command" || token === "-e" || token === "--eval",
  );
}

/** @param {ShellInvocation} invocation @returns {string[]} */
function extractInlineScriptWritePaths(invocation) {
  const text = invocation.tokens.slice(1).join(" ");
  if (!isInlineScriptInvocation(invocation)) return [];

  const hasPythonOpenWrite = /\bopen\s*\([^)]*(?:,\s*|\bmode\s*=\s*)["'][^"']*w[^"']*["']/i.test(text);
  const hasNodeWrite = /\bwriteFile(?:Sync)?\s*\(/.test(text);
  if (!hasPythonOpenWrite && !hasNodeWrite) return [];

  const targets = [...text.matchAll(/\b(?:writeFile(?:Sync)?|open)\s*\(\s*(["'\x60])([^"'\x60]+)\1\s*,/g)];
  if (targets.length && targets.length === [...text.matchAll(/\b(?:writeFile(?:Sync)?|open)\s*\(/g)].length) {
    return targets.map((match) => match[2]);
  }
  const path = findProtectedLiteralPath(text);
  return path ? [path] : [];
}

/** @param {HookRuleId} rule @param {string} reason @returns {string} */
export function withHookRule(rule, reason) {
  return `[rule:${rule}] ${reason}`;
}

/** @param {ShellCommandAnalysis} analysis @returns {{ paths: string[]; unresolved: boolean }} */
function collectShellWritePaths(analysis) {
  /** @type {string[]} */
  const paths = [];
  let unresolved = false;
  analysis.invocations.forEach((invocation) => {
    const targets = [
      ...extractBashWritePaths(invocation.tokens),
      ...extractCommandWritePaths(invocation),
      ...extractInlineScriptWritePaths(invocation),
      ...(invocation.name === "apply_patch" ? extractPatchPaths(analysis.command) : []),
    ].filter(Boolean);
    if (targets.length === 0) return;
    const cwd = invocation.cwd;
    for (const target of targets) {
      const cleanTarget = shellValue(target);
      if (isAbsolute(cleanTarget)) {
        const resolved = resolve(cleanTarget);
        const canonical = canonicalizeAbsolutePath(resolved);
        if (!isInsideRepoRoot(resolved) && !isInsideRepoRoot(canonical)) continue;
        paths.push(resolved);
      } else if (cwd === null) {
        unresolved = true;
      } else {
        paths.push(resolve(cwd, cleanTarget));
      }
    }
  });
  return { paths, unresolved };
}

/** @param {UnknownRecord} hookInput @param {ShellCommandAnalysis} analysis @returns {string[]} */
function collectToolPaths(
  hookInput,
  analysis,
) {
  const toolInput = getToolInput(hookInput);
  const cwd = getHookWorkingDirectory(hookInput);
  return [...new Set(
    [
      toolInput.file_path,
      toolInput.filePath,
      toolInput.path,
      toolInput.filename,
      ...collectArrayPaths(toolInput.files),
      ...collectArrayPaths(toolInput.edits),
      ...extractPatchPaths(toolInput.patch),
      ...extractPatchPaths(String(toolInput.input ?? "")),
      ...(analysis.isRawPatchPayload ? extractPatchPaths(analysis.command) : []),
      ...collectShellWritePaths(analysis).paths,
    ]
      .filter(Boolean)
      .flatMap((path) => policyPaths(path, cwd)),
  )].sort();
}

/** @param {UnknownRecord} [hookInput] @returns {string} */
function collectToolText(hookInput = {}) {
  const toolInput = getToolInput(hookInput);
  /** @type {unknown[]} */
  const chunks = [
    toolInput.content,
    toolInput.new_string,
    toolInput.newString,
    toolInput.patch,
    toolInput.input,
    getCommandFromHookInput(hookInput),
  ];
  if (Array.isArray(toolInput.edits)) {
    chunks.push(
      ...toolInput.edits.map((edit) =>
        isHookObject(edit) ? edit.new_string ?? edit.newString ?? "" : "",
      ),
    );
  }
  return chunks.filter((chunk) => typeof chunk === "string").join("\n");
}

const MIGRATION_PATH = /^worker\/migrations\/.*\.sql$/i;

/** @param {UnknownRecord} hookInput @param {ShellCommandAnalysis} analysis */
function migrationTexts(hookInput, analysis) {
  const input = getToolInput(hookInput);
  const patch = String(input.patch ?? input.input ?? analysis.command);
  const cwd = analysis.invocations.find(({ name }) => name === "apply_patch")?.cwd ?? analysis.cwd;
  /** @type {string[][]} */
  const files = [];
  let migration = false;
  let sawHeader = false;
  for (const line of patch.split(/\r?\n/)) {
    const header = /^\*\*\* ((?:Add|Update|Delete) File|Move to): (.+)$/.exec(line);
    if (header) {
      sawHeader = true;
      if (header[1] !== "Move to" || !files.length) {
        files.push([]);
        migration = false;
      }
      migration ||= policyPaths(header[2], cwd).some((path) => MIGRATION_PATH.test(path));
    } else if (line === "*** End Patch") {
      migration = false;
    } else if (migration && line.startsWith("+")) {
      files[files.length - 1].push(line.slice(1));
    }
  }
  return sawHeader ? files.map((lines) => lines.join("\n")) : [collectToolText(hookInput)];
}

/** @param {readonly string[]} paths @returns {HookViolation | null} */
function findProtectedWrite(paths) {
  for (const path of paths) {
    const file = normalizeLocalPath(path);
    const rule = PROTECTED_WRITE_RULES.find((candidate) => candidate.test(file));
    if (rule) {
      return {
        file,
        reason: withHookRule(
          "protected-write",
          `Direct writes to ${rule.label} are blocked by the Pharos agent hook: ${file}.`,
        ),
        rule: "protected-write",
      };
    }
  }
  return null;
}

/** @param {readonly string[]} tokens @returns {number} */
function gitSubcommandCursor(tokens) {
  let cursor = 1;
  while (cursor < tokens.length) {
    const token = tokens[cursor];
    if (!token) break;

    if (GIT_GLOBAL_VALUE_OPTIONS.has(token)) {
      cursor += 2;
      continue;
    }

    if (GIT_GLOBAL_VALUE_OPTION_PREFIXES.some((option) => token.startsWith(option))) {
      cursor += 1;
      continue;
    }

    if (GIT_GLOBAL_FLAG_OPTIONS.has(token)) {
      cursor += 1;
      continue;
    }

    break;
  }
  return cursor;
}

/** @param {string} sql */
function inspectSql(sql) {
  let reviewed = false;
  let output = "";
  let index = 0;

  while (index < sql.length) {
    const char = sql[index];
    const next = sql[index + 1];

    if (char === "-" && next === "-") {
      const lineStart = sql.lastIndexOf("\n", index - 1) + 1;
      const lineEnd = sql.indexOf("\n", index);
      const line = sql.slice(lineStart, lineEnd === -1 ? sql.length : lineEnd);
      reviewed ||= /^-- pharos:reviewed-dml #[1-9]\d*$/.test(line.trim());
      output += "  ";
      index += 2;
      while (index < sql.length && sql[index] !== "\n") {
        output += " ";
        index += 1;
      }
      continue;
    }

    if (char === "/" && next === "*") {
      output += "  ";
      index += 2;
      while (index < sql.length) {
        if (sql[index] === "*" && sql[index + 1] === "/") {
          output += "  ";
          index += 2;
          break;
        }
        output += sql[index] === "\n" ? "\n" : " ";
        index += 1;
      }
      continue;
    }

    if (char === "'" || char === '"' || char === "`") {
      const quote = char;
      output += " ";
      index += 1;
      while (index < sql.length) {
        if (sql[index] === quote) {
          if (sql[index + 1] === quote) {
            output += "  ";
            index += 2;
            continue;
          }
          output += " ";
          index += 1;
          break;
        }
        output += sql[index] === "\n" ? "\n" : " ";
        index += 1;
      }
      continue;
    }

    output += char;
    index += 1;
  }

  return { sanitized: output, reviewed };
}

/** @param {string} statement @returns {string | null} */
function withQueryKeyword(statement) {
  let depth = 0;
  let closedCte = false;
  /** @type {string | null} */
  let queryKeyword = null;

  for (let index = 4; index < statement.length;) {
    const char = statement[index];
    if (char === "(") {
      depth += 1;
      index += 1;
      continue;
    }
    if (char === ")") {
      if (depth > 0) depth -= 1;
      if (depth === 0) closedCte = true;
      index += 1;
      continue;
    }
    if (/[A-Za-z]/.test(char)) {
      let end = index + 1;
      while (end < statement.length && /[A-Za-z]/.test(statement[end])) end += 1;
      const word = statement.slice(index, end).toLowerCase();
      if (SQL_MUTATING_KEYWORDS.has(word)) return word;
      if (depth === 0 && closedCte && word === "select") queryKeyword = word;
      index = end;
      continue;
    }
    index += 1;
  }

  return queryKeyword;
}

/** @param {string} sql @returns {boolean} */
function isReadOnlySql(sql) {
  const { sanitized } = inspectSql(sql);
  const statements = sanitized
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);
  if (statements.length === 0) return false;

  return statements.every((statement) => {
    const keyword = statement.match(/^([A-Za-z]+)/)?.[1]?.toLowerCase();
    if (!keyword) return false;
    if (SQL_MUTATING_KEYWORDS.has(keyword)) return false;
    if (keyword === "pragma") {
      const isTableInfo =
        /^pragma\s+table_info\b/i.test(statement) || /^pragma\s+[A-Za-z_][A-Za-z0-9_]*\.table_info\b/i.test(statement);
      return isTableInfo && !/=/.test(statement);
    }
    if (keyword === "select" || keyword === "explain") return true;
    if (keyword === "with") return withQueryKeyword(statement) === "select";
    return false;
  });
}

/** @param {string} filePath @param {string} cwd @returns {string | null} */
function readReferencedSqlFile(filePath, cwd) {
  const rawPath = shellValue(filePath).replace(/^file:\/\//, "");
  try {
    return readFileSync(resolve(cwd, rawPath), "utf8");
  } catch {
    return null;
  }
}

/** @param {readonly string[]} tokens @param {string | null} cwd @returns {boolean} */
function inspectRemoteD1ExecuteSql(tokens, cwd) {
  const fileOption = findCommandOptionValue(tokens, "--file");
  if (fileOption.found) {
    return cwd === null || fileOption.value === null || !isReadOnlySql(readReferencedSqlFile(fileOption.value, cwd) ?? "");
  }

  const commandOption = findCommandOptionValue(tokens, "--command");
  if (!commandOption.found || commandOption.value === null) return true;
  return !isReadOnlySql(commandOption.value);
}

/** @param {ShellCommandAnalysis} analysis @returns {boolean} */
function commandInvokesRemoteD1Mutation(analysis) {
  return analysis.invocations.some((invocation) => {
    if (!invocationIsWrangler(invocation) || invocationHasHelpFlag(invocation.tokens)) return false;

    const args = stripWranglerGlobalOptions(invocation.tokens.slice(1));
    if (args[0] !== "d1" || !invocation.tokens.some((token) => token === "--remote" || token.startsWith("--remote="))) {
      return false;
    }

    if (args[1] === "migrations" && args[2] === "apply") {
      return true;
    }

    if (args[1] !== "execute") {
      return false;
    }

    let directory = invocation.cwd;
    const wranglerCwd = findCommandOptionValue(invocation.tokens, "--cwd");
    if (wranglerCwd.found) {
      directory = directory && wranglerCwd.value && !/[$~`]/.test(wranglerCwd.value)
        ? resolve(directory, shellValue(wranglerCwd.value)) : null;
    }
    return inspectRemoteD1ExecuteSql(invocation.tokens, directory);
  });
}

/** @param {ShellCommandAnalysis} analysis @returns {boolean} */
function commandInvokesRawProductionDeploy(analysis) {
  return analysis.invocations.some((invocation) => {
    if (invocationHasHelpFlag(invocation.tokens)) return false;
    if (invocationIsWrangler(invocation) && invocationHasDryRunFlag(invocation.tokens)) return false;

    if (PACKAGE_MANAGER_NAMES.has(invocation.name)) {
      return packageManagerInvokesDeploy(invocation.tokens, invocation.name);
    }

    if (!invocationIsWrangler(invocation)) {
      return false;
    }

    const args = stripWranglerGlobalOptions(invocation.tokens.slice(1));
    return (
      args[0] === "deploy" ||
      (args[0] === "versions" && args[1] === "deploy") ||
      (args[0] === "pages" && args[1] === "deploy")
    );
  });
}

/** @param {readonly string[]} paths @param {UnknownRecord} hookInput @param {ShellCommandAnalysis} analysis @returns {HookViolation | null} */
function findUnsafeMigrationSql(paths, hookInput, analysis) {
  if (!paths.some((path) => MIGRATION_PATH.test(path))) return null;
  const unsafe = migrationTexts(hookInput, analysis).some((text) => {
    // An issue reference reviews DML for this file only. It never permits DDL cleanup.
    const { reviewed, sanitized } = inspectSql(text);
    return [text, sanitized].some((sql) =>
      UNSAFE_MIGRATION_SQL_RE.test(sql) || (!reviewed && /\bdelete\s+from\b/i.test(sql)));
  });
  if (!unsafe) return null;

  return {
    reason: withHookRule(
      "migration-sql",
      "Obvious destructive migration SQL is blocked. D1 cleanup needs a separate coordinated rollout.",
    ),
    rule: "migration-sql",
  };
}

/** @param {ShellCommandAnalysis} analysis @returns {HookViolation | null} */
export function findShellCommandViolation(analysis) {
  if (!analysis.command) return null;

  if (collectShellWritePaths(analysis).unresolved) {
    return { reason: withHookRule("opaque-shell", "Cannot resolve a shell write directory; use a direct invocation with an explicit working directory."), rule: "opaque-shell" };
  }

  if (commandHasUnresolvedShellIndirection(analysis)) {
    return {
      reason: withHookRule("shell-indirection", UNRESOLVED_SHELL_INDIRECTION_VIOLATION_REASON),
      rule: "shell-indirection",
    };
  }

  if (commandHasOpaqueGuardedConstruct(analysis)) {
    return {
      reason: withHookRule("opaque-shell", OPAQUE_SHELL_VIOLATION_REASON),
      rule: "opaque-shell",
    };
  }

  for (const invocation of analysis.invocations) {
    const reason = destructiveGitOperation(invocation);
    if (reason) return { reason: withHookRule("git-destructive", reason), rule: "git-destructive" };
  }

  if (commandInvokesRawProductionDeploy(analysis)) {
    return {
      reason: withHookRule(
        "deploy",
        "Raw production deploy commands are blocked. Use the documented Pharos release flow instead.",
      ),
      rule: "deploy",
    };
  }

  if (commandInvokesRemoteD1Mutation(analysis)) {
    return {
      reason: withHookRule(
        "d1-remote-mutation",
        "Remote D1 mutation commands are blocked by default. Use dry-runs or the coordinated production runbook.",
      ),
      rule: "d1-remote-mutation",
    };
  }

  return null;
}

/** @param {UnknownRecord} hookInput @param {ShellCommandAnalysis} analysis @returns {HookViolation | null} */
function findPreToolUseViolationWithAnalysis(
  hookInput,
  analysis,
) {
  const commandViolation = findShellCommandViolation(analysis);
  if (commandViolation) return commandViolation;

  const paths = collectToolPaths(hookInput, analysis);
  const protectedWrite = findProtectedWrite(paths);
  if (protectedWrite) return protectedWrite;

  return findUnsafeMigrationSql(paths, hookInput, analysis);
}

/** @param {UnknownRecord} [hookInput] @returns {HookViolation | null} */
export function findPreToolUseViolation(hookInput = {}) {
  const analysis = analyzeShellCommand(
    getCommandFromHookInput(hookInput),
    getHookWorkingDirectory(hookInput),
  );
  return findPreToolUseViolationWithAnalysis(hookInput, analysis);
}

/** @param {UnknownRecord} [hookInput] @returns {HookViolation | null} */
export function findPermissionRequestViolation(hookInput = {}) {
  const analysis = analyzeShellCommand(
    getCommandFromHookInput(hookInput),
    getHookWorkingDirectory(hookInput),
  );
  const violation = findPreToolUseViolationWithAnalysis(hookInput, analysis);
  if (!violation) return null;

  if (!commandHasOpaqueGuardedConstruct(analysis) && commandInvokesRawProductionDeploy(analysis)) {
    return {
      reason: withHookRule(
        "deploy",
        "Production deploy permission is denied by the Pharos hook. Use the documented release workflow.",
      ),
      rule: "deploy",
    };
  }
  if (!commandHasOpaqueGuardedConstruct(analysis) && commandInvokesRemoteD1Mutation(analysis)) {
    return {
      reason: withHookRule(
        "d1-remote-mutation",
        "Remote D1 mutation permission is denied by the Pharos hook. Use a dry-run or coordinated runbook.",
      ),
      rule: "d1-remote-mutation",
    };
  }
  return violation;
}

/** @param {HookMode} hookMode @returns {"PreToolUse" | "PermissionRequest" | "SessionStart"} */
export function hookEventName(hookMode) {
  if (hookMode === "pre-tool-use") return "PreToolUse";
  if (hookMode === "permission-request") return "PermissionRequest";
  return "SessionStart";
}

/** @param {UnknownRecord} hookInput @returns {"claude" | "codex" | "unknown"} */
export function getHookHarness(hookInput) {
  // Codex also uses the shared PascalCase event/tool envelope.
  if ("model" in hookInput || "turn_id" in hookInput) return "codex";
  const claudeEvent = hookInput.hook_event_name;
  if (
    typeof claudeEvent === "string" &&
    /^[A-Z][A-Za-z0-9]*$/.test(claudeEvent) &&
    typeof hookInput.tool_name === "string"
  ) {
    return "claude";
  }

  const codexFields = [
    "hookEventName",
    "toolName",
    "toolInput",
    "sessionId",
    "source",
    "model",
    "turn_id",
    "permission_mode",
    "event",
    "tool",
    "arguments",
  ];
  if (codexFields.some((field) => Object.prototype.hasOwnProperty.call(hookInput, field))) return "codex";
  return "unknown";
}

/** @param {UnknownRecord} hookInput @returns {string | null} */
function getDiagnosticTool(hookInput) {
  const tool = hookInput.tool_name ?? hookInput.toolName;
  return typeof tool === "string" ? tool : null;
}

/** @param {string} value @returns {string} */
function sha256Prefix(value) {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

/** @param {UnknownRecord} hookInput @returns {number} */
function countProtectedPaths(hookInput) {
  const analysis = analyzeShellCommand(
    getCommandFromHookInput(hookInput),
    getHookWorkingDirectory(hookInput),
  );
  return collectToolPaths(hookInput, analysis).filter(
    (path) =>
      PROTECTED_WRITE_RULES.some((rule) => rule.test(path)) || MIGRATION_PATH.test(path),
  ).length;
}

/** @param {HookMode} hookMode @param {UnknownRecord} hookInput @param {HookViolation | null} violation @param {boolean} malformed @returns {void} */
export function appendHookDiagnostic(
  hookMode,
  hookInput,
  violation,
  malformed,
) {
  try {
    const configuredPath = process.env.PHAROS_HOOK_DIAGNOSTICS_FILE || "agents/hook-diagnostics.jsonl";
    const diagnosticPath = isAbsolute(configuredPath) ? configuredPath : resolve(REPO_ROOT, configuredPath);
    const command = getCommandFromHookInput(hookInput);
    const record = {
      ts: new Date().toISOString(),
      harness: getHookHarness(hookInput),
      event: hookEventName(hookMode),
      tool: getDiagnosticTool(hookInput),
      decision: hookMode === "session-start" ? "none" : malformed || violation ? "deny" : "allow",
      rule: violation?.rule ?? null,
      commandDigest: sha256Prefix(command),
      pathsProtected: countProtectedPaths(hookInput),
    };
    if (policyPaths(diagnosticPath, REPO_ROOT).some((path) =>
      PROTECTED_WRITE_RULES.some((rule) => rule.test(path)) || MIGRATION_PATH.test(path))) return;
    mkdirSync(dirname(diagnosticPath), { recursive: true });
    const fd = openSync(diagnosticPath, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW | constants.O_NONBLOCK, 0o600);
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.nlink !== 1) return;
      appendFileSync(fd, `${JSON.stringify(record)}\n`, "utf8");
    } finally {
      closeSync(fd);
    }
  } catch {
    // Diagnostics are best-effort and must never affect hook policy or status.
  }
}

/** @param {HookInputDeps} [deps] @returns {HookInputResult} */
export function readHookInput({ readStdin = () => readFileSync(0, "utf8") } = {}) {
  try {
    const raw = readStdin().trim();
    if (!raw) return { input: {}, malformed: true };
    /** @type {unknown} */
    const parsed = JSON.parse(raw);
    return isHookObject(parsed) ? { input: parsed, malformed: false } : { input: {}, malformed: true };
  } catch {
    return { input: {}, malformed: true };
  }
}

/** @param {string} reason */
export function buildToolDenyOutput(reason, hookEventName = "PreToolUse") {
  return {
    decision: "block",
    hookSpecificOutput: {
      hookEventName,
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
    reason,
  };
}

/** @param {string} reason */
export function buildPermissionRequestDenyOutput(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: {
        behavior: "deny",
        message: reason,
      },
    },
  };
}

/** @param {UnknownRecord} [hookInput] */
export function buildPreToolUseHookOutput(hookInput = {}) {
  const violation = findPreToolUseViolation(hookInput);
  if (!violation) {
    return {};
  }

  return buildToolDenyOutput(violation.reason, "PreToolUse");
}

/** @param {UnknownRecord} [hookInput] */
export function buildPermissionRequestHookOutput(hookInput = {}) {
  const violation = findPermissionRequestViolation(hookInput);
  if (!violation) {
    return {};
  }

  return buildPermissionRequestDenyOutput(violation.reason);
}

const usage = "Usage: node scripts/ci/pharos-hook-fast.mjs --hook=pre-tool-use|permission-request [--diagnostics] [--json]";
runDirectCli(import.meta.url, () => {
  const { values } = parseStrictCliArgs(process.argv.slice(2), {
    options: { hook: { type: "string" }, diagnostics: { type: "boolean" }, json: { type: "boolean" } },
  });
  if (writeCliHelpIfRequested(values, usage)) return;
  const mode = values.hook === "PreToolUse" ? "pre-tool-use"
    : values.hook === "PermissionRequest" ? "permission-request" : values.hook;
  assertCliUsage(mode === "pre-tool-use" || mode === "permission-request", "Expected a tool enforcement hook");
  const { input, malformed } = readHookInput();
  const permission = mode === "permission-request";
  /** @type {HookViolation | null} */
  const violation = malformed ? {
    rule: "malformed-hook-input",
    reason: withHookRule("malformed-hook-input",
      "Hook payload was empty or malformed, so no policy could be applied. Enforcement modes deny by default; retry with a well-formed payload."),
  } : permission ? findPermissionRequestViolation(input) : findPreToolUseViolation(input);
  if (values.diagnostics || process.env.PHAROS_HOOK_DIAGNOSTICS === "1") {
    appendHookDiagnostic(mode, input, violation, malformed);
  }
  if (malformed) {
    console.error(`pharos-change-contract: ${violation?.reason}`);
    process.exitCode = 2;
  }
  console.log(JSON.stringify(!violation ? {} : permission
    ? buildPermissionRequestDenyOutput(violation.reason) : buildToolDenyOutput(violation.reason)));
}, { label: "pharos-hook-fast", usage });
