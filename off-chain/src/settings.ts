import {
  type BuiltTx,
  type Data,
  deserializeDatum,
  type IFetcher,
  mConStr0,
  mConStr1,
  networkConfig,
  type NetworkInput,
  resolveScriptHash,
  toMeshUtxo,
  TxBuilder,
  type TxWallet,
  type UTxO,
} from "@meshsdk/core";
import {
  addressToData,
  applyParts,
  launchParts,
  proposalTiming,
  proposeParts,
  SETTINGS_TOKEN_NAME,
  type SettingsDatum,
  type SettingsParams,
  settingsScriptAddress,
  settingsTypedScript,
} from "@contracts-library/meshjs";

import { type ChainProvider, chainTime } from "./chain.js";
import { constrIndex, decodeAddress, intOf, type PlutusJson } from "./datum.js";
import { paymentKeyHash, type SettingsRef } from "./scripts.js";

// Version note: @contracts-library/meshjs (package.json) ships the Settings
// validator that the on-chain code reads through contracts-library-aiken
// (../on-chain/aiken.toml). Bump the two together.
//
// The protocol's Settings instance, driven through @contracts-library/meshjs
// (beta). It holds the parameters governance controls: the pause flag, the two
// fee rates and the treasury. The option and market validators read it as a
// reference input. Changing it takes two transactions: `propose` writes the
// new value as pending, and `apply` makes it current once `applyDelay` ms have
// passed since the proposal's validity window closed, so users always see a
// change coming. The library gives each transaction as Mesh `TxBuilder` parts;
// this module builds them.
//
// No Node-only dependencies.

/**
 * How long a propose transaction stays valid. It must outlast block production
 * (about 20 s on public networks) plus submission; apply waits for it to end.
 */
export const PROPOSE_TTL_MS = 180_000;

/**
 * Lovelace locked with the settings NFT. The Settings UTxO keeps its value for
 * life, and its datum doubles while a proposal is pending, so it is launched
 * with room for that.
 */
export const SETTINGS_LOVELACE = 3_000_000n;

/** Hard ceiling on either fee, in basis points. Mirrors `max_fee_bps` on chain. */
export const MAX_FEE_BPS = 300;

/** The parameters governance controls. Mirrors `ProtocolParams` on chain. */
export type ProtocolParams = {
  /** While true, no vault can be written and no order filled. */
  paused: boolean;
  /** Charged to the writer on the collateral locked, in basis points. */
  writeFeeBps: number;
  /** Charged to the buyer on the premium paid, in basis points. */
  tradeFeeBps: number;
  /** Bech32 address the fees go to. */
  treasury: string;
};

/**
 * The fee on `amount` at `bps`, as the validators work it out: the rate clamped
 * to `[0, MAX_FEE_BPS]`, the result rounded down. Mirrors `protocol_settings.fee`.
 */
export function feeOn(amount: bigint, bps: number): bigint {
  const rate = BigInt(Math.min(Math.max(Math.trunc(bps), 0), MAX_FEE_BPS));
  return (amount * rate) / 10_000n;
}

/**
 * Everything needed to re-derive a Settings instance: its one-shot seed UTxO,
 * the key that may propose and apply changes, and the apply delay. Persist it
 * (see `saveDeployment` in ./node.ts); the protocol's scripts are bound to it.
 */
export type SettingsDeployment = {
  seedUtxo: { txHash: string; outputIndex: number };
  /** Payment key hash allowed to propose and apply changes. */
  authKeyHash: string;
  /** Minimum ms between a proposal's validity window and its apply. */
  applyDelay: number;
};

/** The current parameters and any pending proposal. */
export type SettingsState = {
  params: ProtocolParams;
  pending: { params: ProtocolParams; applyAfter: number } | null;
};

/** The contracts-library parameters of a deployment. */
export function settingsParams(deployment: SettingsDeployment): SettingsParams {
  const auth = { kind: "key", hash: deployment.authKeyHash } as const;
  return {
    seedUtxo: deployment.seedUtxo,
    proposeAuth: auth,
    applyAuth: auth,
    applyDelay: deployment.applyDelay,
    settingsTokenName: SETTINGS_TOKEN_NAME,
  };
}

/**
 * The parameterised settings script. The typed variant only accepts values
 * shaped `Constr(0, [_])`, which `ProtocolSettings` is.
 */
export function settingsScriptFor(deployment: SettingsDeployment) {
  return settingsTypedScript(settingsParams(deployment));
}

/** The settings NFT and address the protocol's validators read. */
export function settingsRefFor(
  deployment: SettingsDeployment,
  networkId: number,
): SettingsRef {
  const script = settingsScriptFor(deployment);
  return {
    policyId: resolveScriptHash(script.code, script.version),
    tokenName: SETTINGS_TOKEN_NAME,
    address: settingsScriptAddress(script, networkId),
  };
}

/**
 * `ProtocolSettings { params }` as Plutus data: `Constr 0 [ProtocolParams]`,
 * where `False` is `Constr 0 []` and `True` is `Constr 1 []`.
 */
export function protocolSettingsData(params: ProtocolParams): Data {
  return mConStr0([
    mConStr0([
      params.paused ? mConStr1([]) : mConStr0([]),
      params.writeFeeBps,
      params.tradeFeeBps,
      addressToData(params.treasury),
    ]),
  ]);
}

function decodeParams(value: PlutusJson | undefined, networkId: number): ProtocolParams {
  const inner = value?.fields?.[0];
  const [paused, writeFeeBps, tradeFeeBps, treasury] = inner?.fields ?? [];
  const flag = constrIndex(paused);
  if (
    constrIndex(value) !== 0 ||
    constrIndex(inner) !== 0 ||
    inner?.fields?.length !== 4 ||
    (flag !== 0 && flag !== 1)
  ) {
    throw new Error("Settings value is not a ProtocolSettings record");
  }
  return {
    paused: flag === 1,
    writeFeeBps: Number(intOf(writeFeeBps)),
    tradeFeeBps: Number(intOf(tradeFeeBps)),
    treasury: decodeAddress(treasury, networkId),
  };
}

/** Plutus `Option`: `Constr 0 [x]` is Some(x), `Constr 1 []` is None. */
function decodeOption(value: PlutusJson | undefined): PlutusJson | null {
  return constrIndex(value) === 0 ? (value?.fields?.[0] ?? null) : null;
}

/** Decode the Settings UTxO's inline datum. */
export function decodeSettings(
  datumCbor: string,
  networkId: number,
): { state: SettingsState; datum: SettingsDatum } {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const [current, next, nextApply] = json.fields ?? [];
  const params = decodeParams(current, networkId);
  const nextValue = decodeOption(next);
  const nextApplyValue = decodeOption(nextApply);
  const pending =
    nextValue && nextApplyValue?.int !== undefined
      ? {
          params: decodeParams(nextValue, networkId),
          applyAfter: Number(nextApplyValue.int),
        }
      : null;
  return {
    state: { params, pending },
    datum: {
      current: protocolSettingsData(params),
      next: pending ? protocolSettingsData(pending.params) : null,
      nextApply: pending ? pending.applyAfter : null,
    },
  };
}

/** The UTxO holding the settings NFT, or undefined if it isn't on chain. */
export async function findSettingsUtxo(
  fetcher: IFetcher,
  settings: SettingsRef,
): Promise<UTxO | undefined> {
  const utxos = await fetcher.fetchAddressUTxOs(
    settings.address,
    settings.policyId + settings.tokenName,
  );
  return utxos.find((u) => u.output.plutusData !== undefined);
}

export type SettingsInput = {
  /**
   * Reads chain state (UTxOs, protocol parameters, cost models) and submits.
   * Give the wallet the same provider object (see `ChainProvider`).
   */
  provider: ChainProvider;
  /** The wallet that pays, signs, and holds the key that may change Settings. */
  wallet: TxWallet;
  /**
   * "preview", "preprod", "mainnet", or a devnet's `customNetwork(...)` (see
   * `resolveNetwork` in ./node.ts). Its slot clock turns the propose/apply
   * validity ranges into slots, and the local evaluator runs the scripts on it.
   */
  network: NetworkInput;
};

/**
 * Build the transaction that launches a new Settings instance owned by the
 * wallet's key: it spends a wallet UTxO as the one-shot seed, mints the settings
 * NFT and locks it with `params`. The treasury defaults to the wallet's own
 * address. Returns the built, UNSIGNED transaction (`await built.sign()` then
 * `await built.submit()`) and the deployment to persist once it is submitted.
 */
export async function launchSettings(
  input: SettingsInput & {
    applyDelay?: number;
    params?: Partial<ProtocolParams>;
  },
): Promise<{ built: BuiltTx; deployment: SettingsDeployment; params: ProtocolParams }> {
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos, changeAddress } = await builder.readPayer(input.wallet);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");

  const authKeyHash = paymentKeyHash(changeAddress);
  const deployment: SettingsDeployment = {
    seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    authKeyHash,
    applyDelay: input.applyDelay ?? 0,
  };
  const params: ProtocolParams = {
    paused: false,
    writeFeeBps: 30,
    tradeFeeBps: 100,
    treasury: changeAddress,
    ...input.params,
  };

  const parts = launchParts({
    script: settingsScriptFor(deployment),
    seedUtxo: toMeshUtxo(seed),
    datum: { current: protocolSettingsData(params), next: null, nextApply: null },
    applyAuth: { kind: "key", hash: authKeyHash },
    networkId: networkConfig(input.network).networkId === 1 ? 1 : 0,
    minUtxoLovelace: SETTINGS_LOVELACE,
  });
  const built = await builder.build(parts, { payer: input.wallet });
  return { built, deployment, params };
}

/** A launched Settings instance: read it, propose a change, apply it. */
export class ProtocolSettings {
  readonly ref: SettingsRef;
  readonly networkId: 0 | 1;
  private readonly input: SettingsInput;
  private readonly deployment: SettingsDeployment;
  private readonly builder: TxBuilder;

  constructor(input: SettingsInput & { deployment: SettingsDeployment }) {
    this.input = input;
    this.deployment = input.deployment;
    this.networkId = networkConfig(input.network).networkId === 1 ? 1 : 0;
    this.ref = settingsRefFor(input.deployment, this.networkId);
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });
  }

  /** The Settings UTxO and its decoded datum. */
  async fetch(): Promise<{ utxo: UTxO; state: SettingsState; datum: SettingsDatum }> {
    const utxo = await findSettingsUtxo(this.input.provider, this.ref);
    if (utxo === undefined) {
      throw new Error(
        `Settings UTxO not found at ${this.ref.address}. ` +
          "Launch it first (`just settings-init`).",
      );
    }
    return { utxo, ...decodeSettings(utxo.output.plutusData!, this.networkId) };
  }

  /** The current parameters and any pending proposal. */
  async read(): Promise<SettingsState> {
    return (await this.fetch()).state;
  }

  /**
   * Build the transaction that proposes new parameters, valid from `now`
   * (default: the chain's) for `ttlMs` (default: `PROPOSE_TTL_MS`). `change`
   * is merged over the current parameters. Returns the built, UNSIGNED
   * transaction and the earliest time (POSIX ms) it can be applied.
   */
  async propose(
    change: Partial<ProtocolParams>,
    options: { now?: number; ttlMs?: number } = {},
  ): Promise<{ built: BuiltTx; applyAfter: number; params: ProtocolParams }> {
    const validFrom = options.now ?? (await chainTime(this.input.provider));
    const { utxo, datum, state } = await this.fetch();
    const params = { ...state.params, ...change };
    const timing = {
      validFrom,
      applyDelay: this.deployment.applyDelay,
      ttlMs: options.ttlMs ?? PROPOSE_TTL_MS,
    };
    const parts = proposeParts({
      ...timing,
      script: settingsScriptFor(this.deployment),
      settingsUtxo: utxo,
      datum,
      newValue: protocolSettingsData(params),
      proposeAuth: { kind: "key", hash: this.deployment.authKeyHash },
    });
    const built = await this.builder.build(parts, { payer: this.input.wallet });
    return { built, applyAfter: proposalTiming(timing).nextApply, params };
  }

  /**
   * Build the transaction that makes the pending proposal current, valid from
   * `now` (default: the chain's). Fails if there is none, or if that time has
   * not reached its `applyAfter`. Returns the built, UNSIGNED transaction.
   */
  async apply(now?: number): Promise<BuiltTx> {
    const validFrom = now ?? (await chainTime(this.input.provider));
    const { utxo, datum } = await this.fetch();
    const parts = applyParts({
      script: settingsScriptFor(this.deployment),
      settingsUtxo: utxo,
      datum,
      validFrom,
      applyAuth: { kind: "key", hash: this.deployment.authKeyHash },
    });
    return this.builder.build(parts, { payer: this.input.wallet });
  }
}
