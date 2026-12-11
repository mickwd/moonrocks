import type { SettingsDeployment } from "./settings.js";

// The published deployments of the protocol, by network. A deployment is its
// Settings instance: the option and market scripts are bound to it, so naming
// it names every address and policy id (see `protocolScripts`). No Node-only
// dependencies.

export type Network = "preview" | "preprod" | "mainnet";

/**
 * The Settings instance of each network the protocol is live on. Launch your
 * own with `just settings-init`: it is saved to settings.json, which takes
 * precedence over this list.
 */
export const DEPLOYMENTS: Partial<Record<Network, SettingsDeployment>> = {};
