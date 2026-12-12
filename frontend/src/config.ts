import { DEPLOYMENTS, type Network, type SettingsDeployment } from "moonrocks-off-chain";

// Build-time configuration, read from .env files (see ../.env.example). Every
// value is optional: with none set the app talks to preprod through Koios's
// public tier, which needs no key, by way of its own origin (./chain/).

const env = import.meta.env;
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

const NETWORKS: readonly Network[] = ["preprod", "preview", "mainnet"];

/** The public network the "live" mode runs against. */
export const NETWORK: Network =
  NETWORKS.find((network) => network === text(env.VITE_CARDANO_NETWORK)) ?? "preprod";

/**
 * Blockfrost project id for `NETWORK` that the browser calls Blockfrost with
 * directly. Meant for static hosting: it is compiled into the site.
 */
export const BLOCKFROST_PROJECT_ID = text(env.VITE_BLOCKFROST_PROJECT_ID);

/**
 * Where the app reads the chain otherwise, and which API is spoken there. By
 * default the page's own origin, ./chain/, which the dev and preview servers
 * (or a reverse proxy on a static host) forward to a provider, adding the key
 * they were given: no key in the bundle, and no CORS to negotiate.
 */
export function chainApi(): { url: string; dialect: "blockfrost" | "koios" } {
  const override = text(env.VITE_CHAIN_URL);
  return {
    url: override !== "" ? override : new URL("chain", document.baseURI).href,
    dialect: text(env.VITE_CHAIN_DIALECT) === "blockfrost" ? "blockfrost" : "koios",
  };
}

/**
 * The Settings instance the app is bound to on `NETWORK`: the one published
 * with the library, unless VITE_SETTINGS_DEPLOYMENT (the JSON `just
 * settings-init` writes to off-chain/settings.json) names your own.
 */
export function liveDeployment(): SettingsDeployment | undefined {
  const override = text(env.VITE_SETTINGS_DEPLOYMENT);
  if (override !== "") {
    try {
      const parsed = JSON.parse(override) as SettingsDeployment;
      if (
        typeof parsed.seedUtxo?.txHash === "string" &&
        typeof parsed.seedUtxo?.outputIndex === "number" &&
        typeof parsed.authKeyHash === "string"
      ) {
        return { ...parsed, applyDelay: Number(parsed.applyDelay ?? 0) };
      }
    } catch {
      // fall through to the published deployment
    }
    console.warn("VITE_SETTINGS_DEPLOYMENT is not a Settings deployment; ignoring it.");
  }
  return DEPLOYMENTS[NETWORK];
}

const EXPLORER = NETWORK === "mainnet" ? "https://cardanoscan.io" : `https://${NETWORK}.cardanoscan.io`;

export const explorer = {
  tx: (hash: string) => `${EXPLORER}/transaction/${hash}`,
  address: (address: string) => `${EXPLORER}/address/${address}`,
  policy: (policyId: string) => `${EXPLORER}/tokenPolicy/${policyId}`,
};

export const FAUCET_URL = "https://docs.cardano.org/cardano-testnets/tools/faucet";
