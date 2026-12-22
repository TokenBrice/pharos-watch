import { describe, expect, it } from "vitest";
import ceur from "../../data/stablecoins/domains/mint-authority/ceur-celo.json";
import chfm from "../../data/stablecoins/domains/mint-authority/chfm-mento.json";
import cusd from "../../data/stablecoins/domains/mint-authority/cusd-celo.json";
import gbpm from "../../data/stablecoins/domains/mint-authority/gbpm-mento.json";
import jpym from "../../data/stablecoins/domains/mint-authority/jpym-mento.json";

const CELO_GOVERNANCE_ADDRESS = "0xd533ca259b330c7a88f74e000a3faea2d63b7972";
const CELO_GOVERNANCE_DOMAIN = `contract:celo:${CELO_GOVERNANCE_ADDRESS}`;

interface MintAuthoritySidecar {
  mintAuthority: {
    controls: readonly {
      chain?: string;
      address?: string;
      failureDomainKeys?: readonly string[];
    }[];
  };
}

describe("Safety Score v9 Mento control identity", () => {
  it.each(Object.entries({ ceur, chfm, cusd, gbpm, jpym }))("%s retains the canonical Celo Governance identity", (_name, sidecar: MintAuthoritySidecar) => {
    const controls = sidecar.mintAuthority.controls.filter(
      (control) => control.address?.toLowerCase() === CELO_GOVERNANCE_ADDRESS,
    );
    expect(controls.length).toBeGreaterThan(0);
    for (const control of controls) {
      expect(control.failureDomainKeys).toEqual([CELO_GOVERNANCE_DOMAIN]);
    }
  });
});
