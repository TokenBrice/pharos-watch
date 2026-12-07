import type { ScenarioCheck } from "./context";
import crvusdChecks from "./crvusd-curve";
import cusdCapChecks from "./cusd-cap";
import daiChecks from "./dai-makerdao";
import eurcChecks from "./eurc-circle";
import ghoChecks from "./gho-aave";
import paxgChecks from "./paxg-paxos";
import rlusdChecks from "./rlusd-ripple";
import usdcChecks from "./usdc-circle";
import usdeChecks from "./usde-ethena";
import usdfChecks from "./usdf-falcon";
import usdgChecks from "./usdg-paxos";
import usdsChecks from "./usds-sky";
import usdtChecks from "./usdt-tether";
import usdtbChecks from "./usdtb-ethena";
import usd1Checks from "./usd1-world-liberty-financial";
import lusdChecks from "./lusd-liquity";
import pusdChecks from "./pusd-polymarket";
import pyusdChecks from "./pyusd-paypal";
import xautChecks from "./xaut-tether";

/** Registry is the CLI's selection and required-chain authority. */
export const FAILURE_SCENARIO_CHECKS: Readonly<Record<string, {
  chainIds: readonly number[];
  checks: readonly ScenarioCheck[];
}>> = {
  "crvusd-curve": { chainIds: [1], checks: crvusdChecks },
  "dai-makerdao": { chainIds: [1], checks: daiChecks },
  "eurc-circle": { chainIds: [1], checks: eurcChecks },
  "gho-aave": { chainIds: [1], checks: ghoChecks },
  "paxg-paxos": { chainIds: [1], checks: paxgChecks },
  "rlusd-ripple": { chainIds: [1], checks: rlusdChecks },
  "usdc-circle": { chainIds: [1], checks: usdcChecks },
  "usde-ethena": { chainIds: [1], checks: usdeChecks },
  "usdf-falcon": { chainIds: [1, 56], checks: usdfChecks },
  "usdg-paxos": { chainIds: [1, 42161], checks: usdgChecks },
  "usds-sky": { chainIds: [1], checks: usdsChecks },
  "usdt-tether": { chainIds: [1], checks: usdtChecks },
  "usdtb-ethena": { chainIds: [1, 42161], checks: usdtbChecks },
  "usd1-world-liberty-financial": { chainIds: [1, 56], checks: usd1Checks },
  "cusd-cap": { chainIds: [1], checks: cusdCapChecks },
  "lusd-liquity": { chainIds: [1], checks: lusdChecks },
  "pusd-polymarket": { chainIds: [1, 137], checks: pusdChecks },
  "pyusd-paypal": { chainIds: [1, 42161], checks: pyusdChecks },
  "xaut-tether": { chainIds: [1, 42161, 56], checks: xautChecks },
};
