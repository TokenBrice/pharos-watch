import { logWorkerEventArgs } from "./structured-log";
import { parseJson as parseJsonValue, type JsonParseResult } from "@shared/lib/json-parse";
import type { ZodType } from "zod";

export interface JsonParseFailure {
  context?: string;
  message: string;
}

export type { JsonParseResult };

interface JsonParseOptions {
  context?: string;
  onFailure?: (failure: JsonParseFailure) => void;
}

function resolveOptions(contextOrOptions?: string | JsonParseOptions): JsonParseOptions {
  return typeof contextOrOptions === "string"
    ? { context: contextOrOptions }
    : contextOrOptions ?? {};
}

function recordFailure(options: JsonParseOptions, message: string): void {
  if (options.onFailure) {
    options.onFailure({ context: options.context, message });
    return;
  }
  if (options.context) {
    logWorkerEventArgs("lib", "warn", `[json-parse] Failed to parse JSON (${options.context}):`, message);
  }
}

export function parseJson(
  value: string | null | undefined,
  contextOrOptions?: string | JsonParseOptions,
): JsonParseResult {
  const result = parseJsonValue(value);
  if (!result.ok && value != null) recordFailure(resolveOptions(contextOrOptions), result.message);
  return result;
}

export function tryParseJson(
  value: string | null | undefined,
  contextOrOptions?: string | JsonParseOptions,
): unknown | null {
  const parsed = parseJson(value, contextOrOptions);
  return parsed.ok ? parsed.value : null;
}

export function parseJsonStringArray(
  value: string | null | undefined,
  contextOrOptions?: string | JsonParseOptions,
  fallback: string[] = [],
): string[] {
  if (!value) return fallback;
  const parsed = parseJson(value, contextOrOptions);
  if (!parsed.ok || !Array.isArray(parsed.value)) return fallback;
  return parsed.value.filter((entry): entry is string => typeof entry === "string");
}

export function parseJsonObject<T extends Record<string, unknown> = Record<string, unknown>>(
  value: string | null | undefined,
  contextOrOptions?: string | JsonParseOptions,
  fallback: T | null = null,
): T | null {
  if (!value) return fallback;
  const parsed = parseJson(value, contextOrOptions);
  if (
    !parsed.ok ||
    parsed.value === null ||
    typeof parsed.value !== "object" ||
    Array.isArray(parsed.value)
  ) {
    return fallback;
  }
  return parsed.value as T;
}

export function parseJsonObjectWithSchema<T extends Record<string, unknown>>(
  value: string | null | undefined,
  schema: ZodType<T>,
  contextOrOptions?: string | JsonParseOptions,
): T | null {
  const parsed = parseJsonObject(value, contextOrOptions);
  if (!parsed) return null;
  const validated = schema.safeParse(parsed);
  return validated.success ? validated.data : null;
}
