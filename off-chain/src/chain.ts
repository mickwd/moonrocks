import type { IFetcher, ISubmitter } from "@meshsdk/core";

// What the library needs from the chain, whichever provider serves it. No
// Node-only dependencies.

/**
 * Where the library reads the chain and sends transactions. Every Mesh
 * provider (BlockfrostProvider, KoiosProvider, YaciProvider, ...) is both.
 * Give a MeshWallet the same provider object: its UTxO reads are cached for
 * 10 s, and a submit clears that cache.
 */
export type ChainProvider = IFetcher & ISubmitter;

/**
 * The chain's "now": the latest block's time (POSIX ms). Validity ranges built
 * from it never start ahead of the slot the node checks them against, as the
 * local clock can while the next block is pending.
 *
 * Blockfrost-compatible providers (Blockfrost, Demeter, Yaci Store) serve
 * `blocks/latest`, Koios serves `tip`. A provider that serves neither falls
 * back to the local clock, a little behind to stay under the node's tip.
 */
export async function chainTime(fetcher: IFetcher): Promise<number> {
  try {
    const block = await fetcher.get("blocks/latest");
    const time = Number(block?.time);
    if (Number.isFinite(time) && time > 0) return time * 1000;
  } catch {
    // not a Blockfrost-compatible provider
  }
  try {
    const tip = await fetcher.get("tip");
    const time = Number((Array.isArray(tip) ? tip[0] : tip)?.block_time);
    if (Number.isFinite(time) && time > 0) return time * 1000;
  } catch {
    // not Koios either
  }
  return Date.now() - 60_000;
}
