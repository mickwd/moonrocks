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
  const known = dialects.get(fetcher);
  if (known !== "koios") {
    try {
      const block = await fetcher.get("blocks/latest");
      const time = Number(block?.time);
      if (Number.isFinite(time) && time > 0) {
        dialects.set(fetcher, "blockfrost");
        return time * 1000;
      }
    } catch {
      // not a Blockfrost-compatible provider
    }
  }
  if (known !== "blockfrost") {
    try {
      const tip = await fetcher.get("tip");
      const time = Number((Array.isArray(tip) ? tip[0] : tip)?.block_time);
      if (Number.isFinite(time) && time > 0) {
        dialects.set(fetcher, "koios");
        return time * 1000;
      }
    } catch {
      // not Koios either
    }
  }
  return Date.now() - 60_000;
}

/** Which of the two a provider answered to, so the other is not asked again. */
const dialects = new WeakMap<IFetcher, "blockfrost" | "koios">();

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until a submitted tx is on chain (its outputs are queryable). Indexers
 * return 404 for a not-yet-included tx, so errors are retried. With `address`,
 * also wait until that address lists the tx's outputs: a public indexer can
 * serve a tx before its address index catches up, and the next command would
 * see a stale wallet.
 */
export async function waitForTx(
  provider: IFetcher,
  txHash: string,
  address?: string,
  timeoutMs = 300_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (
        (await provider.fetchUTxOs(txHash)).length > 0 &&
        (address === undefined ||
          (await provider.fetchAddressUTxOs(address)).some((u) => u.input.txHash === txHash))
      )
        return;
    } catch {
      // not indexed yet
    }
    await wait(2000);
  }
  throw new Error(`tx ${txHash} was not confirmed in time`);
}

/**
 * Wait until the chain (its latest block) reaches `time` (POSIX ms), so a
 * validity range starting there is accepted.
 */
export async function waitUntil(
  provider: IFetcher,
  time: number,
  timeoutMs = 600_000,
): Promise<void> {
  const ms = time - Date.now();
  if (ms > 0) await wait(ms);
  const deadline = Date.now() + timeoutMs;
  while ((await chainTime(provider)) < time) {
    if (Date.now() > deadline) throw new Error("the chain did not advance in time");
    await wait(2000);
  }
}
