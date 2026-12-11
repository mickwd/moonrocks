import { mConStr0, serializeData } from "@meshsdk/core";
import { settingsDatumToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  decodeSettings,
  feeOn,
  MAX_FEE_BPS,
  type ProtocolParams,
  protocolSettingsData,
  type SettingsDeployment,
  settingsRefFor,
} from "./settings.js";

// Offline: Settings script derivation and datum encoding are pure.
const DEPLOYMENT: SettingsDeployment = {
  seedUtxo: {
    txHash: "0000000000000000000000000000000000000000000000000000000000000000",
    outputIndex: 0,
  },
  authKeyHash: "00000000000000000000000000000000000000000000000000000000",
  applyDelay: 0,
};

// An enterprise address and a base address on a test network.
const TREASURY = "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t";
const OTHER =
  "addr_test1qz2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjqp";

const PARAMS: ProtocolParams = {
  paused: false,
  writeFeeBps: 30,
  tradeFeeBps: 100,
  treasury: TREASURY,
};

describe("ProtocolSettings off-chain", () => {
  it("derives the settings NFT and address from a deployment", () => {
    const ref = settingsRefFor(DEPLOYMENT, 0);
    expect(ref.policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(ref.tokenName).toBe("73657474696e6773"); // "settings"
    expect(ref.address.startsWith("addr_test")).toBe(true);
  });

  it("binds the instance to its seed UTxO", () => {
    const other = { ...DEPLOYMENT, seedUtxo: { ...DEPLOYMENT.seedUtxo, outputIndex: 1 } };
    expect(settingsRefFor(other, 0).policyId).not.toBe(
      settingsRefFor(DEPLOYMENT, 0).policyId,
    );
  });

  it("round-trips the parameters and a pending proposal through the datum", () => {
    const next: ProtocolParams = {
      paused: true,
      writeFeeBps: 0,
      tradeFeeBps: 250,
      treasury: OTHER,
    };
    const cbor = serializeData(
      settingsDatumToData({
        current: protocolSettingsData(PARAMS),
        next: protocolSettingsData(next),
        nextApply: 1_700_000_000_000,
      }),
      "Mesh",
    );
    expect(decodeSettings(cbor, 0).state).toEqual({
      params: PARAMS,
      pending: { params: next, applyAfter: 1_700_000_000_000 },
    });
  });

  it("decodes a datum with no pending proposal", () => {
    const cbor = serializeData(
      settingsDatumToData({
        current: protocolSettingsData(PARAMS),
        next: null,
        nextApply: null,
      }),
      "Mesh",
    );
    expect(decodeSettings(cbor, 0).state).toEqual({ params: PARAMS, pending: null });
  });

  it("rejects a value that is not a ProtocolSettings record", () => {
    const cbor = serializeData(
      settingsDatumToData({ current: mConStr0([5]), next: null, nextApply: null }),
      "Mesh",
    );
    expect(() => decodeSettings(cbor, 0)).toThrow(/not a ProtocolSettings record/);
  });
});

describe("feeOn", () => {
  it("rounds down, as the validators do", () => {
    expect(feeOn(1_000_000n, 30)).toBe(3_000n);
    expect(feeOn(999n, 30)).toBe(2n);
    expect(feeOn(100n, 30)).toBe(0n);
  });

  it("clamps the rate to the on-chain cap", () => {
    expect(feeOn(1_000_000n, 10_000)).toBe(feeOn(1_000_000n, MAX_FEE_BPS));
    expect(feeOn(1_000_000n, -50)).toBe(0n);
  });
});
