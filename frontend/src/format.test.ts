import { ADA, type OptionTerms, type ProtocolScripts } from "moonrocks-off-chain";
import { describe, expect, it } from "vitest";

import {
  assetInfo,
  describeSeries,
  duration,
  errorMessage,
  fmt,
  optionSeries,
  parseAmount,
  parseCount,
} from "./format.js";

// Only the ids matter here: nothing below runs a script.
const scripts = {
  optionPolicyId: "aa".repeat(28),
  demoPolicyId: "bb".repeat(28),
} as ProtocolScripts;
const TUSD = { policyId: scripts.demoPolicyId, assetName: "74555344" };
const SERIES = "cc".repeat(28);

const terms = (change: Partial<OptionTerms>): OptionTerms => ({
  writer: { kind: "key", hash: "00".repeat(28) },
  underlying: ADA,
  strike: TUSD,
  underlyingPerOption: 100_000_000n,
  strikePerOption: 50_000_000n,
  expiry: 0,
  series: SERIES,
  ...change,
});

describe("amounts", () => {
  it("formats base units", () => {
    expect(fmt(0n)).toBe("0");
    expect(fmt(1_500_000n)).toBe("1.5");
    expect(fmt(1_234_567_890_123n)).toBe("1,234,567.890123");
    expect(fmt(1_234_567n, 6, 2)).toBe("1.23");
    expect(fmt(-2_000_000n)).toBe("-2");
    expect(fmt(42n, 0)).toBe("42");
  });

  it("parses what it formats, and nothing else", () => {
    expect(parseAmount("1.5")).toBe(1_500_000n);
    expect(parseAmount("1,234.000001")).toBe(1_234_000_001n);
    expect(parseAmount(".5")).toBe(500_000n);
    expect(parseAmount("7", 0)).toBe(7n);
    expect(parseAmount("0.0000001")).toBeNull(); // finer than a lovelace
    expect(parseAmount("")).toBeNull();
    expect(parseAmount("1e6")).toBeNull();
    expect(parseAmount("-1")).toBeNull();
  });

  it("counts whole tokens only", () => {
    expect(parseCount("12")).toBe(12n);
    expect(parseCount("0")).toBeNull();
    expect(parseCount("1.5")).toBeNull();
  });

  it("tells how long is left", () => {
    expect(duration(45_000)).toBe("45s");
    expect(duration(125_000)).toBe("2m 05s");
    expect(duration(3 * 3_600_000 + 5 * 60_000)).toBe("3h 05m");
    expect(duration(50 * 3_600_000)).toBe("2d 2h");
    expect(duration(-5)).toBe("0s");
  });
});

describe("assets", () => {
  it("names ada, demo tokens and option tokens", () => {
    expect(assetInfo(ADA, scripts)).toEqual({ ticker: "ADA", decimals: 6 });
    expect(assetInfo(TUSD, scripts)).toEqual({ ticker: "tUSD", decimals: 6 });
    const option = { policyId: scripts.optionPolicyId, assetName: `6f${SERIES}` };
    expect(assetInfo(option, scripts)).toEqual({ ticker: "option", decimals: 0 });
    expect(optionSeries(option, scripts)).toBe(SERIES);
    // A vault NFT is not an option, and neither is another policy's token.
    expect(optionSeries({ ...option, assetName: `76${SERIES}` }, scripts)).toBeNull();
    expect(optionSeries(TUSD, scripts)).toBeNull();
  });
});

describe("series", () => {
  it("reads ada collateral as a call", () => {
    expect(describeSeries(terms({}), scripts)).toEqual({
      kind: "CALL",
      title: "ADA call @ 0.5 tUSD",
      right: "buy 100 ADA for 50 tUSD",
      pays: "50 tUSD",
      gets: "100 ADA",
    });
  });

  it("reads stable collateral as a put on the strike asset", () => {
    const put = terms({
      underlying: TUSD,
      strike: ADA,
      underlyingPerOption: 40_000_000n,
      strikePerOption: 100_000_000n,
    });
    expect(describeSeries(put, scripts)).toEqual({
      kind: "PUT",
      title: "ADA put @ 0.4 tUSD",
      right: "sell 100 ADA for 40 tUSD",
      pays: "100 ADA",
      gets: "40 tUSD",
    });
  });
});

describe("errors", () => {
  it("says when it was the validator that refused", () => {
    const refused = Object.assign(new Error("Spend[2] failed\nmore"), { code: "EVALUATION_FAILED" });
    expect(errorMessage(refused)).toBe("The validator rejected this transaction. Spend[2] failed");
    expect(errorMessage(new Error("\nThe series has expired\n"))).toBe("The series has expired");
    expect(errorMessage({ info: "User declined" })).toBe("User declined");
  });
});
