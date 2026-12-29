import { runGeneratorCli } from "../lib/generated-artifacts";
import { syncGeneratedPerCoinAsset } from "../lib/stablecoin-catalog-sources";

runGeneratorCli(import.meta.url, check => {
  const result = syncGeneratedPerCoinAsset({ check });
  if (check) {
    console.log(
      `[stablecoin-catalog] ${result.generatedFile}: OK (${result.perCoinCount} per-coin source files)`,
    );
  } else {
    const action = result.changed ? "updated" : "already current";
    console.log(
      `[stablecoin-catalog] ${result.generatedFile}: ${action} (${result.perCoinCount} per-coin source files)`,
    );
  }
});
