import { DEPLOYMENTS, type Network, type SettingsDeployment } from "moonrocks-off-chain";

// Build-time configuration, read from .env files (see ../.env.example). Every
// value is optional: with none set the app talks to preprod through Koios's
// public tier, which needs no key, by way of its own origin (./koios/).

const env = import.meta.env;
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

const NETWORKS: readonly Network[] = ["preprod", "preview", "mainnet"];

/** The public network the "live" mode runs against. */
export const NETWORK: Network =
  NETWORKS.find((network) => network === text(env.VITE_CARDANO_NETWORK)) ?? "preprod";

/** Blockfrost project id for `NETWORK`. Used when set. */
export const BLOCKFROST_PROJECT_ID = text(env.VITE_BLOCKFROST_PROJECT_ID);

/**
 * Base URL of the Koios API the app calls when no Blockfrost project id is
 * set. Koios sends browsers no CORS headers, so by default this is the page's
 * own origin: ./koios/api/v1, which the dev and preview servers (or a reverse
 * proxy on a static host) forward to Koios.
 */
export function koiosUrl(): string {
  const override = text(env.VITE_KOIOS_URL);
  return override !== "" ? override : new URL("koios/api/v1", document.baseURI).href;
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
