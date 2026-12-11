// Native assets as the protocol names them: a policy id and an asset name, both
// in hex. Ada is the empty policy with the empty name, as on chain.

/** A native asset. Ada is `{ policyId: "", assetName: "" }`. */
export type AssetId = {
  /** 28 bytes in hex; empty for ada. */
  policyId: string;
  /** Up to 32 bytes in hex; empty for ada. */
  assetName: string;
};

export const ADA: AssetId = { policyId: "", assetName: "" };

export function isAda(asset: AssetId): boolean {
  return asset.policyId === "";
}

export function sameAsset(a: AssetId, b: AssetId): boolean {
  return a.policyId === b.policyId && a.assetName === b.assetName;
}

/** The unit Mesh keys a value by: `"lovelace"`, or policy id + asset name. */
export function unitOf(asset: AssetId): string {
  return isAda(asset) ? "lovelace" : asset.policyId + asset.assetName;
}

/** The asset a Mesh unit names. */
export function assetOf(unit: string): AssetId {
  if (unit === "lovelace" || unit === "") return ADA;
  if (!/^[0-9a-f]{56,120}$/.test(unit) || unit.length % 2 !== 0) {
    throw new Error(`Not an asset unit: ${unit}`);
  }
  return { policyId: unit.slice(0, 56), assetName: unit.slice(56) };
}

/** Quantities by unit, as providers return them and as parts take them. */
export type Value = Record<string, bigint>;

/** The value of a Mesh UTxO as quantities by unit. Lovelace is always there. */
export function valueOf(amount: readonly { unit: string; quantity: string }[]): Value {
  const value: Value = { lovelace: 0n };
  for (const { unit, quantity } of amount) {
    value[unit] = (value[unit] ?? 0n) + BigInt(quantity);
  }
  return value;
}

export function quantityOf(value: Value, asset: AssetId): bigint {
  return value[unitOf(asset)] ?? 0n;
}

/** `value` with `delta` of `asset` added (negative to take away); zeros dropped. */
export function adjust(value: Value, asset: AssetId, delta: bigint): Value {
  const unit = unitOf(asset);
  const next = { ...value, [unit]: (value[unit] ?? 0n) + delta };
  if (next[unit]! < 0n) {
    throw new Error(`Not enough ${unit}: ${value[unit] ?? 0n} held, ${-delta} needed`);
  }
  if (next[unit] === 0n && unit !== "lovelace") delete next[unit];
  return next;
}
