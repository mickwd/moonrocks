import {
  type Data,
  minCoin,
  networkConfig,
  type NetworkInput,
  output,
  type OutputPart,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";

import { type AssetId, isAda, unitOf } from "./assets.js";
import { type ChainProvider, chainTime } from "./chain.js";
import { protocolScripts, type ProtocolScripts, type SettingsRef } from "./scripts.js";
import { decodeSettings, findSettingsUtxo, type ProtocolParams } from "./settings.js";

// What every Moonrocks transaction is built from: the chain, the wallet, the
// network and the Settings instance the validators are bound to. The vault and
// market modules build on it. No Node-only dependencies.

/**
 * How long a transaction with an upper validity bound stays valid. It must
 * outlast signing and block production; a script transaction cannot be valid
 * further ahead than the ledger can tell the time of a slot.
 */
export const TX_TTL_MS = 180_000;

export type ProtocolInput = {
  /**
   * Reads chain state (UTxOs, protocol parameters, cost models) and submits.
   * Give the wallet the same provider object (see `ChainProvider`).
   */
  provider: ChainProvider;
  /** The wallet that pays, gets the change, and signs. */
  wallet: TxWallet;
  /**
   * "preview", "preprod", "mainnet", or a devnet's `customNetwork(...)`. Its
   * slot clock turns validity times into slots, and the local evaluator runs
   * the scripts on it.
   */
  network: NetworkInput;
  /** The Settings instance the option and market validators are bound to. */
  settings: SettingsRef;
};

/** A deployment of the protocol as one wallet sees it. */
export class Protocol {
  readonly provider: ChainProvider;
  readonly wallet: TxWallet;
  readonly settings: SettingsRef;
  readonly networkId: 0 | 1;
  /** The scripts bound to `settings`, with their hashes and addresses. */
  readonly scripts: ProtocolScripts;
  /**
   * One builder builds every transaction. It reads protocol parameters and
   * cost models from the provider, and works out the scripts' execution units
   * with Mesh's local evaluator.
   */
  readonly builder: TxBuilder;

  constructor(input: ProtocolInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.settings = input.settings;
    this.networkId = networkConfig(input.network).networkId === 1 ? 1 : 0;
    this.scripts = protocolScripts(input.settings, this.networkId);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  /** The chain's "now" (POSIX ms): the time of its latest block. */
  now(): Promise<number> {
    return chainTime(this.provider);
  }

  /** The wallet's UTxOs and change address. */
  payer() {
    return this.builder.readPayer(this.wallet);
  }

  /** The Settings UTxO, to attach as a reference input. */
  async settingsUtxo(): Promise<UTxO> {
    const utxo = await findSettingsUtxo(this.provider, this.settings);
    if (utxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.settings.address}. ` +
          "Launch the Settings instance first (`just settings-init`).",
      );
    }
    return utxo;
  }

  /** The Settings UTxO and the parameters it holds now. */
  async currentParams(): Promise<{ utxo: UTxO; params: ProtocolParams }> {
    const utxo = await this.settingsUtxo();
    const { state } = decodeSettings(utxo.output.plutusData!, this.networkId);
    return { utxo, params: state.params };
  }

  /** The least lovelace the ledger lets an output hold. */
  async minLovelace(part: OutputPart): Promise<bigint> {
    const { params } = await this.builder.chain();
    return minCoin(part, params);
  }

  /**
   * An output paying `amount` of `asset` to `address` under `tag` as its
   * inline datum, the way the validators look for a payment. It also holds
   * `lovelace` on top, and never less ada than the ledger asks of an output:
   * a small ada payment is rounded up to it.
   */
  async payment(pay: {
    address: string;
    asset: AssetId;
    amount: bigint;
    tag: Data;
    lovelace?: bigint;
    label?: string;
  }): Promise<OutputPart> {
    const extra = pay.lovelace ?? 0n;
    const lovelace = isAda(pay.asset) ? pay.amount + extra : extra;
    // An output given no lovelace holds the minimum it needs.
    const part = (held?: bigint) =>
      output({
        address: pay.address,
        value: {
          ...(held !== undefined && { lovelace: held }),
          ...(!isAda(pay.asset) && { [unitOf(pay.asset)]: pay.amount }),
        },
        datum: { type: "inline", data: pay.tag },
        label: pay.label,
      });
    if (lovelace === 0n) return part();
    const least = await this.minLovelace(part(lovelace));
    return part(lovelace > least ? lovelace : least);
  }
}
