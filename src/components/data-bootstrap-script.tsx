import { DATA_BOOTSTRAP_SCRIPT_SRC } from "@/lib/data-bootstrap-script";

/**
 * Emits the non-executable JSON bootstrap manifest followed immediately by the
 * versioned synchronous first-party loader so parser-time fetches start in-place
 * without executable inline JavaScript under strict static `script-src 'self'`.
 */
export function DataBootstrapScript({ targetId, json }: { targetId: string; json: string }) {
  return (
    <>
      <script id={targetId} type="application/json" dangerouslySetInnerHTML={{ __html: json }} />
      <script src={DATA_BOOTSTRAP_SCRIPT_SRC} data-bootstrap-target={targetId} />
    </>
  );
}
