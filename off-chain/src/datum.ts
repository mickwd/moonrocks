import {
  type Data,
  deserializeDatum,
  mConStr0,
  mConStr1,
  mConStr2,
  pubKeyAddress,
  scriptAddress,
  serializeAddressObj,
} from "@meshsdk/core";
import {
  addressToData,
  type Credential,
  credentialToData,
  nftNameFromRef,
} from "@contracts-library/meshjs";

import type { AssetId } from "./assets.js";

// Encoders and decoders for the protocol's datums and redeemers. They mirror
// ../../on-chain/lib/moonrocks/types.ak field for field. No Node-only
// dependencies.

export type { Credential };

/** An output reference: the transaction that made the output and its index. */
export type OutRef = { txHash: string; outputIndex: number };

// -------------------------------- asset names --------------------------------

/** Prefix of an option token's asset name: "o". */
export const OPTION_PREFIX = "6f";
/** Prefix of a vault NFT's asset name: "v". */
export const VAULT_PREFIX = "76";

/**
 * The series a seed UTxO gives: the first 28 bytes of
 * `blake2b_256(serialise_data(seed))`. Mirrors `series_of` in vault.ak.
 */
export function seriesOf(seed: OutRef): string {
  return nftNameFromRef(seed).slice(0, 56);
}

export function optionName(series: string): string {
  return OPTION_PREFIX + series;
}

export function vaultName(series: string): string {
  return VAULT_PREFIX + series;
}

// ---------------------------------- encoders ---------------------------------

function assetData(asset: AssetId): Data {
  return mConStr0([asset.policyId, asset.assetName]);
}

export function outRefData(ref: OutRef): Data {
  return mConStr0([ref.txHash, ref.outputIndex]);
}

/** The terms of an option series, as the vault's datum holds them. */
export type OptionTerms = {
  /** Who wrote the option: retires unsold options and reclaims after expiry. */
  writer: Credential;
  /** Locked as collateral and delivered on exercise. */
  underlying: AssetId;
  /** Paid on exercise. */
  strike: AssetId;
  /** Units of `underlying` one option token delivers. */
  underlyingPerOption: bigint;
  /** Units of `strike` one option token costs to exercise. */
  strikePerOption: bigint;
  /** POSIX milliseconds. Exercise before it, reclaim after it. */
  expiry: number;
  /** 28 bytes in hex; names the vault NFT and the option token. */
  series: string;
};

export function optionDatum(terms: OptionTerms): Data {
  return mConStr0([
    credentialToData(terms.writer),
    assetData(terms.underlying),
    assetData(terms.strike),
    terms.underlyingPerOption,
    terms.strikePerOption,
    terms.expiry,
    terms.series,
  ]);
}

/** A sell order, as its datum holds it. */
export type OrderTerms = {
  /** Bech32 address paid on a fill; its payment credential may cancel. */
  seller: string;
  offered: AssetId;
  ask: AssetId;
  /** Units of `ask` per unit of `offered`. */
  unitPrice: bigint;
};

export function orderDatum(terms: OrderTerms): Data {
  return mConStr0([
    addressToData(terms.seller),
    assetData(terms.offered),
    assetData(terms.ask),
    terms.unitPrice,
  ]);
}

/** Redeemers of the option minting policy. */
export const optionMint = {
  write: (seed: OutRef): Data => mConStr0([outRefData(seed)]),
  burn: (): Data => mConStr1([]),
};

/** Redeemers for spending a vault. */
export const vaultAction = {
  exercise: (): Data => mConStr0([]),
  retire: (): Data => mConStr1([]),
  reclaim: (): Data => mConStr2([]),
};

/** Redeemers for spending a sell order. */
export const orderAction = {
  buy: (): Data => mConStr0([]),
  cancel: (): Data => mConStr1([]),
};

// ---------------------------------- decoders ---------------------------------

/** Plutus data as `deserializeDatum` returns it. */
export type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
};

/**
 * A Plutus constructor index, or null for any other value. Every JS object
 * inherits a `constructor` property, so check its type, not its presence.
 */
export function constrIndex(value: PlutusJson | undefined): number | null {
  const index = value?.constructor;
  return typeof index === "number" || typeof index === "bigint" ? Number(index) : null;
}

function fieldsOf(value: PlutusJson | undefined, index: number, count: number): PlutusJson[] {
  if (constrIndex(value) !== index || value?.fields?.length !== count) {
    throw new Error("Unexpected datum shape");
  }
  return value.fields;
}

function bytesOf(value: PlutusJson | undefined): string {
  if (typeof value?.bytes !== "string") throw new Error("Expected bytes in datum");
  return value.bytes;
}

export function intOf(value: PlutusJson | undefined): bigint {
  if (value?.int === undefined) throw new Error("Expected an integer in datum");
  return BigInt(value.int);
}

function decodeAsset(value: PlutusJson | undefined): AssetId {
  const [policy, name] = fieldsOf(value, 0, 2);
  return { policyId: bytesOf(policy), assetName: bytesOf(name) };
}

function decodeCredential(value: PlutusJson | undefined): Credential {
  const index = constrIndex(value);
  if ((index !== 0 && index !== 1) || value?.fields?.length !== 1) {
    throw new Error("Expected a credential in datum");
  }
  return { kind: index === 0 ? "key" : "script", hash: bytesOf(value.fields[0]) };
}

/**
 * Decode an on-chain `Address` into bech32 on the given network. A pointer
 * stake credential is dropped: the protocol never writes one.
 */
export function decodeAddress(value: PlutusJson | undefined, networkId: number): string {
  const [payment, stake] = fieldsOf(value, 0, 2);
  const credential = decodeCredential(payment);
  let stakeHash: string | undefined;
  let stakeIsScript = false;
  if (constrIndex(stake) === 0) {
    const inline = stake?.fields?.[0];
    if (constrIndex(inline) === 0) {
      const staking = decodeCredential(inline?.fields?.[0]);
      stakeHash = staking.hash;
      stakeIsScript = staking.kind === "script";
    }
  }
  const address =
    credential.kind === "key"
      ? pubKeyAddress(credential.hash, stakeHash, stakeIsScript)
      : scriptAddress(credential.hash, stakeHash, stakeIsScript);
  return serializeAddressObj(address, networkId);
}

/** Decode a vault's inline datum. Throws on anything that is not one. */
export function decodeOptionDatum(datumCbor: string): OptionTerms {
  const [writer, underlying, strike, perOption, strikePerOption, expiry, series] =
    fieldsOf(deserializeDatum<PlutusJson>(datumCbor), 0, 7);
  return {
    writer: decodeCredential(writer),
    underlying: decodeAsset(underlying),
    strike: decodeAsset(strike),
    underlyingPerOption: intOf(perOption),
    strikePerOption: intOf(strikePerOption),
    expiry: Number(intOf(expiry)),
    series: bytesOf(series),
  };
}

/** Decode a sell order's inline datum. Throws on anything that is not one. */
export function decodeOrderDatum(datumCbor: string, networkId: number): OrderTerms {
  const [seller, offered, ask, unitPrice] = fieldsOf(
    deserializeDatum<PlutusJson>(datumCbor),
    0,
    4,
  );
  return {
    seller: decodeAddress(seller, networkId),
    offered: decodeAsset(offered),
    ask: decodeAsset(ask),
    unitPrice: intOf(unitPrice),
  };
}
