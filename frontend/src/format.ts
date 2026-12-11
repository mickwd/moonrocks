import {
  type AssetId,
  isAda,
  OPTION_PREFIX,
  type OptionTerms,
  type ProtocolScripts,
  VAULT_PREFIX,
} from "moonrocks-off-chain";

// Turning base units, asset ids and option terms into something to read.

export type AssetInfo = { ticker: string; decimals: number };

function hexToText(hex: string): string | null {
  if (hex.length === 0 || hex.length % 2 !== 0) return null;
  let text = "";
  for (let i = 0; i < hex.length; i += 2) {
    const code = Number.parseInt(hex.slice(i, i + 2), 16);
    if (code < 0x20 || code > 0x7e) return null;
    text += String.fromCharCode(code);
  }
  return text;
}

/** The demo faucet's tokens stand in for stablecoins: 6 decimals, like ada. */
export function isDemoToken(asset: AssetId, scripts: ProtocolScripts): boolean {
  return asset.policyId === scripts.demoPolicyId;
}

/** The series an asset is the option token of, if it is one. */
export function optionSeries(asset: AssetId, scripts: ProtocolScripts): string | null {
  return asset.policyId === scripts.optionPolicyId && asset.assetName.startsWith(OPTION_PREFIX)
    ? asset.assetName.slice(OPTION_PREFIX.length)
    : null;
}

export function assetInfo(asset: AssetId, scripts: ProtocolScripts): AssetInfo {
  if (isAda(asset)) return { ticker: "ADA", decimals: 6 };
  if (isDemoToken(asset, scripts)) {
    return { ticker: hexToText(asset.assetName) ?? "demo", decimals: 6 };
  }
  if (asset.policyId === scripts.optionPolicyId) {
    const vault = asset.assetName.startsWith(VAULT_PREFIX);
    return { ticker: vault ? "vault" : "option", decimals: 0 };
  }
  return { ticker: hexToText(asset.assetName) ?? short(asset.policyId), decimals: 0 };
}

/** Base units as a decimal number, thousands separated, trailing zeros dropped. */
export function fmt(amount: bigint, decimals = 6, maxFraction = decimals): string {
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const base = 10n ** BigInt(decimals);
  const whole = (abs / base).toLocaleString("en-US");
  const fraction = (abs % base)
    .toString()
    .padStart(decimals, "0")
    .slice(0, maxFraction)
    .replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction === "" ? "" : `.${fraction}`}`;
}

/** `fmt` with the asset's decimals and ticker. */
export function fmtAsset(amount: bigint, asset: AssetId, scripts: ProtocolScripts): string {
  const info = assetInfo(asset, scripts);
  return `${fmt(amount, info.decimals)} ${info.ticker}`;
}

/** A decimal number as base units; null when it is not one, or too precise. */
export function parseAmount(text: string, decimals = 6): bigint | null {
  const clean = text.trim().replace(/,/g, "");
  if (clean === "" || clean === "." || !/^\d*(\.\d*)?$/.test(clean)) return null;
  const [whole = "", fraction = ""] = clean.split(".");
  if (fraction.length > decimals) return null;
  return BigInt(whole || "0") * 10n ** BigInt(decimals) + BigInt(fraction.padEnd(decimals, "0") || "0");
}

/** A positive whole number of tokens; null otherwise. */
export function parseCount(text: string): bigint | null {
  const clean = text.trim().replace(/,/g, "");
  if (!/^\d+$/.test(clean)) return null;
  const count = BigInt(clean);
  return count > 0n ? count : null;
}

export function short(hex: string, head = 6, tail = 4): string {
  return hex.length <= head + tail + 1 ? hex : `${hex.slice(0, head)}…${hex.slice(-tail)}`;
}

export function shortAddress(address: string): string {
  return short(address, 12, 6);
}

/** "3d 4h", "2h 05m", "45s": how long `ms` is. */
export function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(seconds / 86_400);
  const hours = Math.floor((seconds % 86_400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${String(minutes).padStart(2, "0")}m`;
  if (minutes > 0) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${seconds}s`;
}

export function dateTime(ms: number): string {
  return new Date(ms).toLocaleString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function decimalRatio(numerator: bigint, numDecimals: number, denominator: bigint, denDecimals: number) {
  const value = Number(numerator) / 10 ** numDecimals / (Number(denominator) / 10 ** denDecimals);
  return Number.isFinite(value) ? Number(value.toPrecision(6)).toString() : "?";
}

/**
 * An option series the way a trader names it. On chain there is only "burn the
 * token, pay the strike, take the underlying": a series whose collateral is the
 * stable side reads as a put on the other asset, anything else as a call.
 */
export type SeriesView = {
  kind: "CALL" | "PUT";
  /** e.g. "ADA call @ 0.5 tUSD" */
  title: string;
  /** What one option lets its holder do, e.g. "buy 100 ADA for 50 tUSD". */
  right: string;
  /** What exercising one option pays in / takes out. */
  pays: string;
  gets: string;
};

export function describeSeries(terms: OptionTerms, scripts: ProtocolScripts): SeriesView {
  const underlying = assetInfo(terms.underlying, scripts);
  const strike = assetInfo(terms.strike, scripts);
  const pays = `${fmt(terms.strikePerOption, strike.decimals)} ${strike.ticker}`;
  const gets = `${fmt(terms.underlyingPerOption, underlying.decimals)} ${underlying.ticker}`;
  const put = isDemoToken(terms.underlying, scripts) && !isDemoToken(terms.strike, scripts);
  if (put) {
    const price = decimalRatio(
      terms.underlyingPerOption,
      underlying.decimals,
      terms.strikePerOption,
      strike.decimals,
    );
    return {
      kind: "PUT",
      title: `${strike.ticker} put @ ${price} ${underlying.ticker}`,
      right: `sell ${pays} for ${gets}`,
      pays,
      gets,
    };
  }
  const price = decimalRatio(
    terms.strikePerOption,
    strike.decimals,
    terms.underlyingPerOption,
    underlying.decimals,
  );
  return {
    kind: "CALL",
    title: `${underlying.ticker} call @ ${price} ${strike.ticker}`,
    right: `buy ${gets} for ${pays}`,
    pays,
    gets,
  };
}

/** A failure as one readable line. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    if (code === "EVALUATION_FAILED") {
      return `The validator rejected this transaction. ${firstLine(error.message)}`;
    }
    return firstLine(error.message);
  }
  if (typeof error === "object" && error !== null && "info" in error) {
    return String((error as { info: unknown }).info);
  }
  return String(error);
}

function firstLine(message: string): string {
  const line = message.split("\n").find((part) => part.trim() !== "") ?? message;
  return line.length > 320 ? `${line.slice(0, 320)}…` : line;
}
