import { readFile } from "node:fs/promises";
import { afterEach, expect, it, vi } from "vitest";
import { main } from "../check-dwellir-catalog-drift";

vi.mock("node:fs/promises", () => ({ readFile: vi.fn() }));
const exitCode = process.exitCode;
afterEach(() => {
  process.exitCode = exitCode;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("reports archive upgrades, missing hosts, renamed routes and new networks offline", async () => {
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const row = (slug: string, chain_id: number | null) => ({
    slug, chain_id, endpoints: [{ fqdn: `api-${slug}-mainnet-archive.n.dwellir.com` }],
  });
  vi.mocked(readFile).mockResolvedValue(JSON.stringify([row("renamed", 143), row("polkadot", null), row("fantom", 250)]));
  await main(["--catalog-file", "fixture.json", "--fail-on-drift"]);
  expect(JSON.parse(String(output.mock.calls[0][0]))).toMatchObject({
    archiveUpgrades: [{ chainId: "monad" }], namingDrift: [{ chainId: "monad" }],
    newlySupported: [{ chainId: "polkadot" }, { chainId: "fantom" }],
    missingHosts: expect.arrayContaining(["api-aptos-mainnet.n.dwellir.com", "api-monad-mainnet-full.n.dwellir.com"]),
  });
  expect(process.exitCode).toBe(1);
  expect(fetch).not.toHaveBeenCalled();
});

it("aggregates analytics without exposing keys, tokens or extra error facets", async () => {
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  vi.stubEnv("DWELLIR_TOKEN", "private-token");
  const row = { domain: "example.n.dwellir.com", method: "eth_call", api_key: "private-key", requests: 2, responses: 1 };
  const replies = [{ total_requests: 4, total_responses: 2 }, [row, row],
    { fqdns: [], rpc_methods: [{ rpc_method: "private-token", count: 1 }], api_keys: ["private-key"] }];
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(replies.shift())));
  await main(["--mode", "reconcile-usage"]);
  const json = String(output.mock.calls[0][0]);
  expect(json).not.toContain("private-");
  expect(JSON.parse(json).usage).toMatchObject([{ method: "eth_call", requests: 4, responses: 2 }]);
});
