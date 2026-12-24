import { fetchEvmCallHexAtBlock, type EvmBlockHeader, type EvmRpcOptions } from "../../../lib/evm-rpc";
import { encodeAddressCallData } from "../../../lib/evm-selectors";

const BLOCK_REWARD = "0x481c034c6d9441db23ea48de68bcae812c5d39ba";
const HOME_BRIDGE = "0x7301cfa0e1756b71869e93d4e4dca5c7d0eb0aa6";
const MINTED_TOTALLY_BY_BRIDGE_SELECTOR = "0xb4a523e8";
const TOTAL_BURNT_COINS_SELECTOR = "0x0e8162ba";

/**
 * All native xDAI at one block: what the bridge has minted less what it has burned. WXDAI's own
 * `totalSupply()` counts only the coins someone has wrapped.
 */
export async function fetchXdaiNativeSupply(block: EvmBlockHeader, rpcOptions: EvmRpcOptions): Promise<bigint | null> {
  // Whole words only: a cut-off burn counter would add over a billion burned coins back.
  const read = async (contract: string, data: string) => {
    const word = await fetchEvmCallHexAtBlock("gnosis", contract, data, block.number, { ...rpcOptions, stateBlockHash: block.hash });
    return word?.length === 66 ? BigInt(word) : null;
  };
  const minted = await read(BLOCK_REWARD, encodeAddressCallData(MINTED_TOTALLY_BY_BRIDGE_SELECTOR, HOME_BRIDGE));
  if (minted == null) return null;
  const burnt = await read(HOME_BRIDGE, TOTAL_BURNT_COINS_SELECTOR);
  // Over a billion xDAI have been burned, so an empty counter is a bad read too.
  if (!burnt) return null;
  if (burnt > minted) throw new Error("xDAI burned exceeds xDAI minted");
  return minted - burnt;
}
