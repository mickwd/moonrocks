import { type BuiltTx, mConStr0, mint, stringToHex } from "@meshsdk/core";

import type { AssetId } from "./assets.js";
import type { Protocol } from "./protocol.js";
import type { ProtocolScripts } from "./scripts.js";

// TEST ONLY. The demo token faucet: a policy anyone can mint under, so anyone
// can get tokens to write, trade and exercise options with on a test network.
// No Moonrocks validator depends on it. No Node-only dependencies.

/** Ticker of the demo stablecoin. It has 6 decimals, like ada. */
export const DEMO_TOKEN = "tUSD";

/** A demo token as an asset; `name` is its ticker in text. */
export function demoAsset(scripts: ProtocolScripts, name = DEMO_TOKEN): AssetId {
  return { policyId: scripts.demoPolicyId, assetName: stringToHex(name) };
}

/**
 * Build the transaction that mints `amount` units of a demo token to the
 * wallet (a negative amount burns). Returns the built, UNSIGNED transaction.
 */
export function mintDemoTokens(
  protocol: Protocol,
  amount: bigint,
  name = DEMO_TOKEN,
): Promise<BuiltTx> {
  if (amount === 0n) throw new Error("amount must not be zero");
  return protocol.builder.build(
    mint.plutus({
      script: protocol.scripts.demoToken,
      redeemer: { data: mConStr0([]) },
      assets: { [stringToHex(name)]: amount },
    }),
    { payer: protocol.wallet },
  );
}
