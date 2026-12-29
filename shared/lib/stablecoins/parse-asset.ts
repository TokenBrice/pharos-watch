import type { z } from "zod";

function formatSchemaIssues(error: z.ZodError): string {
  const issues = error.issues;
  const shown = issues
    .slice(0, 8)
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "<root>";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
  return issues.length > 8 ? `${shown} … (+${issues.length - 8} more)` : shown;
}

export function parseWithSchema<T>(schema: z.ZodType<T>, input: unknown, label: string): T {
  const result = schema.safeParse(input);
  if (result.success) {
    return result.data;
  }

  throw new Error(`[stablecoin-assets] Invalid ${label}: ${formatSchemaIssues(result.error)}`);
}
