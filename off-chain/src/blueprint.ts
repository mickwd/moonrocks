import { bundledBlueprint } from "./blueprint.generated.js";

// The on-chain blueprint is bundled in at build time from
// ../blueprint/plutus.json (see scripts/bundle-blueprint.mjs), so the library
// always knows its validators: consumers never supply them. This module has no
// Node-only dependencies, so it is safe to import in a browser.

/**
 * Shape of the CIP-57 blueprint produced by the on-chain `aiken build`. Only
 * the fields this library reads are named; the index signatures tolerate the
 * many other fields a real plutus.json carries (preamble, redeemer, datum, …).
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** The compiled validators of the protocol, before their parameters are applied. */
export type ProtocolValidators = {
  /** The option vault: minting policy and spending validator in one script. */
  option: string;
  /** The premium market's spending validator. */
  market: string;
  /** The test-only faucet policy. */
  demoToken: string;
};

// Aiken prefixes validator titles with their module name, e.g.
// "option.option.mint". We match on the "<validator>.<purpose>" suffix so the
// lookup is independent of the module (file) name.
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `Validator "${suffix}" not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

/** Pull the protocol's validators out of a blueprint. */
export function getValidators(blueprint: Blueprint): ProtocolValidators {
  return {
    option: findValidator(blueprint, "option.mint"),
    market: findValidator(blueprint, "market.spend"),
    demoToken: findValidator(blueprint, "demo_token.mint"),
  };
}

/** The blueprint inlined at build time, or null if none was bundled. */
export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

/**
 * The validators bundled at build time. Throws if none was bundled: build the
 * on-chain component and run the off-chain `just build`.
 */
export function getBundledValidators(): ProtocolValidators {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`.",
    );
  }
  return getValidators(bundledBlueprint);
}
