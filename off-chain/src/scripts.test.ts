import { serializeData } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { ADA, adjust, assetOf, unitOf, valueOf } from "./assets.js";
import { hasBundledBlueprint } from "./blueprint.js";
import {
  decodeOptionDatum,
  decodeOrderDatum,
  optionDatum,
  optionName,
  type OptionTerms,
  orderDatum,
  type OrderTerms,
  seriesOf,
  vaultName,
} from "./datum.js";
import { protocolScripts, type SettingsRef, vaultAddress } from "./scripts.js";
import { settingsRefFor } from "./settings.js";

// Offline: script parameterisation, address derivation and datum encoding are
// pure. The script tests need the blueprint, bundled before tests run (the npm
// "pretest" hook), so they run only once the on-chain component has been built.
const bundled = hasBundledBlueprint();

const SEED = {
  txHash: "0000000000000000000000000000000000000000000000000000000000000000",
  outputIndex: 0,
};
const KEY = "00000000000000000000000000000000000000000000000000000000";
const BASE =
  "addr_test1qz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjqp";
const ENTERPRISE = "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t";
const TOKEN = { policyId: "44".repeat(28), assetName: "74555344" };

function settingsRef(outputIndex: number): SettingsRef {
  return settingsRefFor(
    { seedUtxo: { ...SEED, outputIndex }, authKeyHash: KEY, applyDelay: 0 },
    0,
  );
}

describe("protocol scripts", () => {
  it.runIf(bundled)("derives policy ids and addresses from the bundled blueprint", () => {
    const scripts = protocolScripts(settingsRef(0), 0);
    expect(scripts.optionPolicyId).toMatch(/^[0-9a-f]{56}$/);
    expect(scripts.marketHash).toMatch(/^[0-9a-f]{56}$/);
    expect(scripts.demoPolicyId).toMatch(/^[0-9a-f]{56}$/);
    expect(scripts.marketAddress.startsWith("addr_test1w")).toBe(true);
    expect(new Set([scripts.optionPolicyId, scripts.marketHash, scripts.demoPolicyId]).size).toBe(3);
  });

  it.runIf(bundled)("binds the option and market scripts to the Settings instance", () => {
    const a = protocolScripts(settingsRef(0), 0);
    const b = protocolScripts(settingsRef(1), 0);
    expect(b.optionPolicyId).not.toBe(a.optionPolicyId);
    expect(b.marketAddress).not.toBe(a.marketAddress);
    // The faucet takes no parameters: it is the same everywhere.
    expect(b.demoPolicyId).toBe(a.demoPolicyId);
  });

  it.runIf(bundled)("gives a vault the writer's stake credential", () => {
    const scripts = protocolScripts(settingsRef(0), 0);
    const bare = vaultAddress(scripts);
    const staked = vaultAddress(scripts, BASE);
    expect(bare.startsWith("addr_test1w")).toBe(true);
    expect(staked.startsWith("addr_test1z")).toBe(true);
    // An address with no stake part gives the bare script address.
    expect(vaultAddress(scripts, ENTERPRISE)).toBe(bare);
  });
});

describe("series names", () => {
  it("derives a 28-byte series from the seed, one per seed", () => {
    const series = seriesOf(SEED);
    expect(series).toMatch(/^[0-9a-f]{56}$/);
    expect(seriesOf({ ...SEED, outputIndex: 1 })).not.toBe(series);
    expect(optionName(series)).toBe(`6f${series}`); // "o"
    expect(vaultName(series)).toBe(`76${series}`); // "v"
  });
});

describe("datums", () => {
  const cbor = (data: Parameters<typeof serializeData>[0]) => serializeData(data, "Mesh");

  it("round-trips an option datum", () => {
    const terms: OptionTerms = {
      writer: { kind: "key", hash: KEY },
      underlying: ADA,
      strike: TOKEN,
      underlyingPerOption: 1_000_000n,
      strikePerOption: 500_000n,
      expiry: 1_800_000_000_000,
      series: seriesOf(SEED),
    };
    expect(decodeOptionDatum(cbor(optionDatum(terms)))).toEqual(terms);
    const script: OptionTerms = { ...terms, writer: { kind: "script", hash: "11".repeat(28) } };
    expect(decodeOptionDatum(cbor(optionDatum(script)))).toEqual(script);
  });

  it("round-trips an order datum, keeping the seller's stake credential", () => {
    const terms: OrderTerms = { seller: BASE, offered: TOKEN, ask: ADA, unitPrice: 30_000n };
    expect(decodeOrderDatum(cbor(orderDatum(terms)), 0)).toEqual(terms);
    const plain = { ...terms, seller: ENTERPRISE };
    expect(decodeOrderDatum(cbor(orderDatum(plain)), 0)).toEqual(plain);
  });

  it("refuses a datum of another shape", () => {
    const order = cbor(
      orderDatum({ seller: BASE, offered: TOKEN, ask: ADA, unitPrice: 1n }),
    );
    expect(() => decodeOptionDatum(order)).toThrow();
  });
});

describe("values", () => {
  it("names assets the way Mesh keys a value", () => {
    expect(unitOf(ADA)).toBe("lovelace");
    expect(unitOf(TOKEN)).toBe(TOKEN.policyId + TOKEN.assetName);
    expect(assetOf(unitOf(TOKEN))).toEqual(TOKEN);
    expect(assetOf("lovelace")).toEqual(ADA);
    expect(() => assetOf("xyz")).toThrow();
  });

  it("adds and takes away, dropping tokens that reach zero", () => {
    const value = valueOf([
      { unit: "lovelace", quantity: "5000000" },
      { unit: unitOf(TOKEN), quantity: "10" },
    ]);
    expect(adjust(value, TOKEN, -4n)[unitOf(TOKEN)]).toBe(6n);
    expect(unitOf(TOKEN) in adjust(value, TOKEN, -10n)).toBe(false);
    expect(adjust(value, ADA, 1n).lovelace).toBe(5_000_001n);
    expect(() => adjust(value, TOKEN, -11n)).toThrow(/Not enough/);
  });
});
