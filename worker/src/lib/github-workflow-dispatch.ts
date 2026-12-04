import { toErrorMessage } from "@shared/lib/error-utils";
import { throwIfAborted } from "./abort";
import { GITHUB_OWNER, GITHUB_REPO } from "./github-repo";
import { cancelResponseBodyQuietly, readResponseSnippetWithTimeout } from "./response-body";

const DISPATCH_TIMEOUT_MS = 10_000;
const DISPATCH_ERROR_SNIPPET = { timeoutMs: 2_000, maxBytes: 1_024, maxChars: 160 } as const;

export type GithubWorkflowDispatchResult = { ok: true } | { ok: false; reason: string };

/**
 * One `workflow_dispatch` on `main`, bounded by a ten-second timeout composed
 * with the caller's signal. Accepted bodies are cancelled; rejected ones yield
 * a bounded snippet. A transport failure is a reported reason, never a throw,
 * unless the caller's own signal aborted.
 */
export async function dispatchGithubWorkflow({
  token,
  workflowFile,
  inputs,
  userAgent,
  signal,
}: {
  token: string;
  workflowFile: string;
  inputs?: Record<string, string>;
  userAgent: string;
  signal?: AbortSignal;
}): Promise<GithubWorkflowDispatchResult> {
  const timeoutSignal = AbortSignal.timeout(DISPATCH_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  let response: Response;
  try {
    response = await fetch(
      `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/actions/workflows/${workflowFile}/dispatches`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": userAgent,
        },
        body: JSON.stringify(inputs ? { ref: "main", inputs } : { ref: "main" }),
        signal: requestSignal,
      },
    );
  } catch (error) {
    throwIfAborted(signal);
    return { ok: false, reason: `dispatch-failed:${toErrorMessage(error).slice(0, 80)}` };
  }
  if (response.ok) {
    await cancelResponseBodyQuietly(response);
    return { ok: true };
  }
  const snippet = await readResponseSnippetWithTimeout(response, DISPATCH_ERROR_SNIPPET, signal);
  await cancelResponseBodyQuietly(response);
  return { ok: false, reason: `dispatch-http-${response.status}${snippet ? `: ${snippet}` : ""}` };
}
