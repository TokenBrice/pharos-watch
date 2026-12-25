import { withNoindex } from "../lib/noindex";
import { createSelectorSnapshot, type SelectorSnapshotEnv } from "../selector-snapshot/[[path]]";

export const onRequest = async ({ request, env }: { request: Request; env: SelectorSnapshotEnv }): Promise<Response> =>
  withNoindex(await createSelectorSnapshot(request, env));
