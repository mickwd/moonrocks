// Library entry point. Re-exports the framework-agnostic core so the package
// can be imported from a backend or a frontend:
//
//   import { connect } from "moonrocks-off-chain";
//   const { vaults, market } = connect({ provider, wallet, network, settings });
//
// Node-only helpers (building a wallet from environment variables, persisting
// the Settings deployment) live behind the "moonrocks-off-chain/node" subpath
// so they never reach a browser bundle.
import { Market } from "./market.js";
import { OptionVaults } from "./options.js";
import { Protocol, type ProtocolInput } from "./protocol.js";

export * from "./assets.js";
export * from "./blueprint.js";
export * from "./chain.js";
export * from "./datum.js";
export * from "./deployments.js";
export * from "./faucet.js";
export * from "./market.js";
export * from "./options.js";
export * from "./protocol.js";
export * from "./scripts.js";
export * from "./settings.js";

/** The protocol as one wallet uses it: its vaults and its market. */
export type Moonrocks = {
  protocol: Protocol;
  vaults: OptionVaults;
  market: Market;
};

/**
 * Bind the protocol to a chain, a wallet and a Settings instance. Builds
 * nothing and reads nothing: every method of `vaults` and `market` does.
 */
export function connect(input: ProtocolInput): Moonrocks {
  const protocol = new Protocol(input);
  return { protocol, vaults: new OptionVaults(protocol), market: new Market(protocol) };
}
