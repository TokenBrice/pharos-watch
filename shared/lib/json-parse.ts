import { toErrorMessage } from "./error-utils";

export type JsonParseResult =
  | { ok: true; value: unknown }
  | { ok: false; message: string };

/** Parse a captured value without emitting operational diagnostics. */
export function parseJson(value: string | null | undefined): JsonParseResult {
  if (value == null) return { ok: false, message: "missing JSON value" };
  try {
    return { ok: true, value: JSON.parse(value) as unknown };
  } catch (error) {
    return { ok: false, message: toErrorMessage(error) };
  }
}
