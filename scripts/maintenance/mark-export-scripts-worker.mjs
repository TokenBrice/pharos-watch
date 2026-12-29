import { parentPort, workerData } from "node:worker_threads";
import { register as registerCommonJs } from "tsx/cjs/api";
import { register as registerEsm } from "tsx/esm/api";

if (!parentPort) {
  throw new Error("mark-export-scripts-worker.mjs must run inside a worker thread");
}

// Register in this thread explicitly: Node 24's --import tsx registration is
// main-thread-only.
registerCommonJs();
registerEsm();

const { processHtmlFilesBatch } = await import("./mark-export-scripts.ts");
const result = await processHtmlFilesBatch(workerData.root, workerData.files);
parentPort.postMessage(result);
