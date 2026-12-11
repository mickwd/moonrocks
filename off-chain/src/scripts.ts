import {
  applyParamsToScript,
  deserializeAddress,
  type PlutusScript,
  resolveScriptHash,
  scriptAddress,
  serializeAddressObj,
} from "@meshsdk/core";

import { getBundledValidators } from "./blueprint.js";

// The protocol's scripts with their parameters applied, and what derives from
// them: policy ids, script hashes and addresses. Pure: no wallet or network
// access, so a frontend can call it to show an address before building
// anything. No Node-only dependencies.

/** Plutus language version the on-chain validators are compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/**
 * The Settings instance that governs the protocol: the settings NFT (policy id
 * + hex token name) and the address of the UTxO holding it. See
 * `settingsRefFor` in ./settings.ts.
 */
export type SettingsRef = {
  policyId: string;
  tokenName: string;
  address: string;
};

export type ProtocolScripts = {
  /** The option vault script: minting policy and spending validator. */
  option: PlutusScript;
  /** Its hash: the policy id of every vault NFT and option token. */
  optionPolicyId: string;
  /** The premium market's spending validator. */
  market: PlutusScript;
  marketHash: string;
  /** Where sell orders sit: the market script, with no stake credential. */
  marketAddress: string;
  /** TEST ONLY: the faucet policy anyone can mint under. */
  demoToken: PlutusScript;
  demoPolicyId: string;
  networkId: 0 | 1;
};

/**
 * Apply the Settings instance to the option and market validators and derive
 * their hashes and addresses on the given network. A different Settings
 * instance gives different scripts: a deployment is its Settings instance.
 */
export function protocolScripts(
  settings: SettingsRef,
  networkId: 0 | 1,
): ProtocolScripts {
  const validators = getBundledValidators();
  const params = [settings.policyId, settings.tokenName];

  const option: PlutusScript = {
    code: applyParamsToScript(validators.option, params),
    version: LANGUAGE_VERSION,
  };
  const market: PlutusScript = {
    code: applyParamsToScript(validators.market, params),
    version: LANGUAGE_VERSION,
  };
  const demoToken: PlutusScript = {
    code: applyParamsToScript(validators.demoToken, []),
    version: LANGUAGE_VERSION,
  };

  const marketHash = resolveScriptHash(market.code, LANGUAGE_VERSION);
  return {
    option,
    optionPolicyId: resolveScriptHash(option.code, LANGUAGE_VERSION),
    market,
    marketHash,
    marketAddress: serializeAddressObj(scriptAddress(marketHash), networkId),
    demoToken,
    demoPolicyId: resolveScriptHash(demoToken.code, LANGUAGE_VERSION),
    networkId,
  };
}

/** The payment key hash behind an address; throws for a script address. */
export function paymentKeyHash(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error(`${address} has no payment key`);
  return pubKeyHash;
}

/**
 * The address of a writer's vaults: the option script as payment credential
 * and the stake credential of `stakeFrom`, so the collateral keeps earning the
 * writer's staking rewards. An address without a stake credential gives the
 * bare script address.
 */
export function vaultAddress(scripts: ProtocolScripts, stakeFrom?: string): string {
  const stake = stakeFrom ? deserializeAddress(stakeFrom) : undefined;
  const stakeHash = stake?.stakeCredentialHash || stake?.stakeScriptCredentialHash;
  return serializeAddressObj(
    scriptAddress(
      scripts.optionPolicyId,
      stakeHash || undefined,
      Boolean(stake?.stakeScriptCredentialHash),
    ),
    scripts.networkId,
  );
}
