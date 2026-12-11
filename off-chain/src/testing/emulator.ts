import {
  type AccountInfo,
  type Asset,
  type AssetMetadata,
  type BlockInfo,
  customNetwork,
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  type GovernanceProposalInfo,
  type IFetcher,
  type ISubmitter,
  MeshWallet,
  type NetworkConfig,
  type Protocol as ProtocolParameters,
  signedKeyHashes,
  toMeshUtxo,
  type TransactionInfo,
  TxBuilder,
  type UTxO,
} from "@meshsdk/core";

import type { Value } from "../assets.js";

// NOT A REAL CHAIN. A chain that lives in memory: a UTxO set, a clock and the
// ledger rules a transaction can still break once it is built (spent inputs,
// validity interval, missing signatures). Scripts are not run again on submit:
// the builder already ran them, with Mesh's local evaluator, on the very
// inputs and validity interval the transaction carries.
//
// It lets the whole protocol be exercised by `just test` on any machine, with
// no devnet (the devnet integration test runs the same flows against a node),
// and it is the chain behind the web app's sandbox. No Node-only dependencies.

const SLOT_MS = 1000;

const outRef = (txHash: string, outputIndex: number) => `${txHash}#${outputIndex}`;

/** A made-up transaction hash. Web Crypto: the same in Node and in a browser. */
function randomHash(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(32));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export class Emulator implements IFetcher, ISubmitter {
  /** The emulated network: 1 s slots from a fixed start, network id 0. */
  readonly config: NetworkConfig;
  /** The time of the latest block, POSIX ms. Move it with `advance`. */
  now: number;
  private readonly utxos = new Map<string, UTxO>();
  private readonly reader: TxBuilder;

  constructor(start = Date.UTC(2026, 0, 1)) {
    // A block's time is the start of its slot: keep the clock on slot
    // boundaries, as a node's tip is, whatever instant it is started at.
    start = Math.floor(start / SLOT_MS) * SLOT_MS;
    this.now = start;
    this.config = customNetwork({
      name: "emulator",
      systemStart: start - 1_000_000 * SLOT_MS,
      slotLengthMs: SLOT_MS,
      epochLength: 432_000,
    });
    // Reads submitted transactions back; never looks anything up.
    this.reader = new TxBuilder({
      network: this.config,
      params: DEFAULT_PROTOCOL_PARAMETERS,
      costModels: this.costModels(),
    });
  }

  private costModels(): number[][] {
    return [DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, DEFAULT_V3_COST_MODEL_LIST];
  }

  // -------------------------------- test controls ------------------------------

  /** Let `ms` pass (rounded up to whole slots): the next block is that much later. */
  advance(ms: number): void {
    this.now += Math.ceil(ms / SLOT_MS) * SLOT_MS;
  }

  /** Create a UTxO out of thin air, as a faucet would. */
  fund(address: string, value: Value): UTxO {
    const utxo: UTxO = {
      input: { txHash: randomHash(), outputIndex: 0 },
      output: {
        address,
        amount: Object.entries(value).map(([unit, quantity]) => ({
          unit,
          quantity: quantity.toString(),
        })),
      },
    };
    this.utxos.set(outRef(utxo.input.txHash, 0), utxo);
    return utxo;
  }

  /** A fresh wallet on this chain holding `ada` ADA in a few UTxOs. */
  async wallet(ada = 10_000n): Promise<{ wallet: MeshWallet; address: string }> {
    const wallet = new MeshWallet({
      networkId: 0,
      fetcher: this,
      submitter: this,
      key: { type: "mnemonic", words: MeshWallet.brew() as string[] },
    });
    await wallet.init();
    const address = await wallet.getChangeAddress();
    // One small UTxO to serve as collateral, the rest to spend.
    this.fund(address, { lovelace: 10_000_000n });
    this.fund(address, { lovelace: (ada * 1_000_000n) / 2n });
    this.fund(address, { lovelace: (ada * 1_000_000n) / 2n });
    return { wallet, address };
  }

  /** Everything an address holds, by unit. */
  balance(address: string): Value {
    const total: Value = { lovelace: 0n };
    for (const utxo of this.utxos.values()) {
      if (utxo.output.address !== address) continue;
      for (const { unit, quantity } of utxo.output.amount) {
        total[unit] = (total[unit] ?? 0n) + BigInt(quantity);
      }
    }
    return total;
  }

  // ---------------------------------- ISubmitter -------------------------------

  async submitTx(tx: string): Promise<string> {
    const read = await this.reader.fromCbor(tx, { knownUtxos: [...this.utxos.values()] });
    const spent = read.inputs.map((utxo) => outRef(utxo.txHash, utxo.outputIndex));
    const needed = [
      ...spent,
      ...read.referenceInputs.map((utxo) => outRef(utxo.txHash, utxo.outputIndex)),
    ];
    for (const ref of needed) {
      if (!this.utxos.has(ref)) throw new Error(`BadInputsUTxO: ${ref} is spent or unknown`);
    }

    const slot = this.reader.slotAt(this.now);
    const { invalidBefore, invalidHereafter } = read.validity ?? {};
    if (invalidBefore !== undefined && slot < invalidBefore) {
      throw new Error(`OutsideValidityIntervalUTxO: slot ${slot} is before ${invalidBefore}`);
    }
    if (invalidHereafter !== undefined && slot >= invalidHereafter) {
      throw new Error(`OutsideValidityIntervalUTxO: slot ${slot} is not before ${invalidHereafter}`);
    }

    const signed = new Set(await signedKeyHashes(tx));
    for (const keyHash of read.signers.keyHashes) {
      if (!signed.has(keyHash)) {
        throw new Error(`MissingVKeyWitnessesUTXOW: ${keyHash} did not sign`);
      }
    }

    for (const ref of spent) this.utxos.delete(ref);
    for (const output of read.outputs) {
      this.utxos.set(outRef(output.txHash, output.outputIndex), toMeshUtxo(output));
    }
    // Every transaction makes a block, one slot later.
    this.now += SLOT_MS;
    return read.txHash;
  }

  // ----------------------------------- IFetcher --------------------------------

  async fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]> {
    return [...this.utxos.values()].filter(
      (utxo) =>
        utxo.output.address === address &&
        (asset === undefined || utxo.output.amount.some(({ unit }) => unit === asset)),
    );
  }

  async fetchUTxOs(hash: string, index?: number): Promise<UTxO[]> {
    return [...this.utxos.values()].filter(
      (utxo) =>
        utxo.input.txHash === hash && (index === undefined || utxo.input.outputIndex === index),
    );
  }

  async fetchAssetAddresses(asset: string): Promise<{ address: string; quantity: string }[]> {
    const held = new Map<string, bigint>();
    for (const utxo of this.utxos.values()) {
      for (const { unit, quantity } of utxo.output.amount) {
        if (unit !== asset) continue;
        held.set(utxo.output.address, (held.get(utxo.output.address) ?? 0n) + BigInt(quantity));
      }
    }
    return [...held].map(([address, quantity]) => ({ address, quantity: quantity.toString() }));
  }

  async fetchCollectionAssets(policyId: string): Promise<{ assets: Asset[] }> {
    const supply = new Map<string, bigint>();
    for (const utxo of this.utxos.values()) {
      for (const { unit, quantity } of utxo.output.amount) {
        if (unit.startsWith(policyId)) supply.set(unit, (supply.get(unit) ?? 0n) + BigInt(quantity));
      }
    }
    return {
      assets: [...supply].map(([unit, quantity]) => ({ unit, quantity: quantity.toString() })),
    };
  }

  async fetchProtocolParameters(): Promise<ProtocolParameters> {
    return DEFAULT_PROTOCOL_PARAMETERS;
  }

  async fetchCostModels(): Promise<number[][]> {
    return this.costModels();
  }

  /** The one raw endpoint the library reads: the latest block, for the time. */
  async get(url: string): Promise<unknown> {
    if (url === "blocks/latest") {
      return { time: Math.floor(this.now / 1000), slot: this.reader.slotAt(this.now) };
    }
    throw new Error(`The emulator does not serve ${url}`);
  }

  private unsupported(what: string): never {
    throw new Error(`The emulator does not support ${what}`);
  }

  async fetchAccountInfo(): Promise<AccountInfo> {
    return this.unsupported("fetchAccountInfo");
  }

  async fetchAddressTxs(): Promise<TransactionInfo[]> {
    return this.unsupported("fetchAddressTxs");
  }

  async fetchAssetMetadata(): Promise<AssetMetadata> {
    return this.unsupported("fetchAssetMetadata");
  }

  async fetchBlockInfo(): Promise<BlockInfo> {
    return this.unsupported("fetchBlockInfo");
  }

  async fetchTxInfo(): Promise<TransactionInfo> {
    return this.unsupported("fetchTxInfo");
  }

  async fetchGovernanceProposal(): Promise<GovernanceProposalInfo> {
    return this.unsupported("fetchGovernanceProposal");
  }
}
