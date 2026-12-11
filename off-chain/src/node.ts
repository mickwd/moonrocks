import { existsSync, readFileSync, writeFileSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  BlockfrostProvider,
  customNetwork,
  KoiosProvider,
  MeshWallet,
  type NetworkInput,
  YaciProvider,
} from "@meshsdk/core";

import { chainTime } from "./chain.js";
import { DEPLOYMENTS, type Network } from "./deployments.js";
import { connect, type Moonrocks } from "./index.js";
import { ProtocolSettings, type SettingsDeployment } from "./settings.js";

// Node-only helpers: reading configuration from the environment, persisting the
// Settings deployment, and wiring up a provider + wallet. Importing this in a
// browser bundle would pull in `node:fs` (via dotenv); frontends import the
// package root ("."), which already carries the bundled blueprint, and bring
// their own browser wallet.

const NETWORK_IDS = { preview: 0, preprod: 0, mainnet: 1 } as const;
export type { Network };

// Demeter's Blockfrost-compatible API, authenticated by the key in the hostname.
const demeterUrl = (network: Network, apiKey: string) =>
  `https://${apiKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;

// How this project reaches the chain. The choice is driven entirely by the
// shared ../.env, which is the cardano-init interface contract's connection
// seam: this code never names the tool that wrote it.
//
//   - INDEXER_URL set: a local devnet is up (e.g. Yaci DevKit). Use a
//     YaciProvider against its Blockfrost-compatible API; no API key is
//     needed, and the devnet's faucet (YACI_ADMIN_URL) can fund wallets.
//   - INDEXER_URL absent: a public provider for CARDANO_NETWORK, the first one
//     configured: Blockfrost (BLOCKFROST_PROJECT_ID), Demeter's
//     Blockfrost-compatible API (DEMETER_API_KEY), else Koios, which needs no
//     key (KOIOS_API_KEY raises its rate limits).
export type NodeProvider = BlockfrostProvider | YaciProvider | KoiosProvider;

export type ProviderConfig =
  | { kind: "yaci"; url: string; adminUrl?: string }
  | { kind: "blockfrost"; projectId: string }
  | { kind: "demeter"; url: string }
  | { kind: "koios"; network: Network; apiKey?: string };

export type NodeEnv = {
  network: Network;
  networkId: 0 | 1;
  provider: ProviderConfig;
  mnemonic: string[];
};

export type EnvResult =
  | { ok: true; env: NodeEnv }
  | { ok: false; missing: string[] };

/** The dotenv files read, in order; the first to set a key wins. */
export const ENV_FILES = ["../.env", ".env.local", ".env"];

/**
 * Load configuration from the environment. Reads the given dotenv files (the
 * shared `../.env` for CARDANO_NETWORK + the infrastructure connection details,
 * and the gitignored `.env.local` for secrets) without overriding anything
 * already set in `process.env`.
 *
 * MNEMONIC is the only requirement: a local devnet (INDEXER_URL) needs no key,
 * and without one the public fallback is Koios, which needs none either.
 * CARDANO_NETWORK is optional (preview | preprod | mainnet; default preprod).
 */
export function loadEnv(envFiles = ENV_FILES): EnvResult {
  for (const path of envFiles) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }

  const network = ((process.env.CARDANO_NETWORK ?? "").trim() || "preprod") as Network;
  const mnemonicRaw = process.env.MNEMONIC ?? "";
  const indexerUrl = (process.env.INDEXER_URL ?? "").trim();

  const missing: string[] = [];
  if (!(network in NETWORK_IDS))
    missing.push("CARDANO_NETWORK (one of preview|preprod|mainnet)");
  const known = network in NETWORK_IDS ? network : "preprod";

  // The connection seam: a local devnet (INDEXER_URL) wins over any public
  // provider.
  const blockfrost = (process.env.BLOCKFROST_PROJECT_ID ?? "").trim();
  const demeter = (process.env.DEMETER_API_KEY ?? "").trim();
  const koios = (process.env.KOIOS_API_KEY ?? "").trim();
  let provider: ProviderConfig;
  if (indexerUrl) {
    const adminUrl = (process.env.YACI_ADMIN_URL ?? "").trim();
    provider = { kind: "yaci", url: indexerUrl, adminUrl: adminUrl || undefined };
  } else if (blockfrost) {
    if (!blockfrost.startsWith(known)) {
      missing.push(`BLOCKFROST_PROJECT_ID for ${known} (the one set is for another network)`);
    }
    provider = { kind: "blockfrost", projectId: blockfrost };
  } else if (demeter) {
    provider = { kind: "demeter", url: demeterUrl(known, demeter) };
  } else {
    provider = { kind: "koios", network: known, apiKey: koios || undefined };
  }

  // A signing wallet is needed in every mode.
  if (!mnemonicRaw.trim()) missing.push("MNEMONIC (create one with `just wallet`)");
  if (missing.length > 0) return { ok: false, missing };

  return {
    ok: true,
    env: {
      network,
      networkId: NETWORK_IDS[network],
      provider,
      mnemonic: mnemonicRaw.trim().split(/\s+/),
    },
  };
}

/** Construct the chain provider described by the resolved environment. */
export function createProvider(config: ProviderConfig): NodeProvider {
  switch (config.kind) {
    case "yaci":
      // Two-arg form wires up the faucet/topup admin API when available.
      return config.adminUrl
        ? new YaciProvider(config.url, config.adminUrl)
        : new YaciProvider(config.url);
    case "blockfrost":
      return new BlockfrostProvider(config.projectId);
    case "demeter":
      // A URL (not a project id) selects Mesh's custom-endpoint mode.
      return new BlockfrostProvider(config.url);
    case "koios": {
      // Mesh types the token as required; Koios's public tier takes none.
      const host = config.network === "mainnet" ? "api" : config.network;
      return new KoiosProvider(host as "preprod", config.apiKey as string);
    }
  }
}

/**
 * The network to build for. A public network is known by name. A local
 * devnet is described as a `customNetwork` with its own slot clock (it
 * restarts with a new genesis): its slot length and epoch length from the
 * indexer's `/genesis` when it serves one (else 1 s slots), and its start from
 * the latest block's time and slot.
 */
export async function resolveNetwork(
  env: NodeEnv,
  provider: NodeProvider,
): Promise<NetworkInput> {
  if (env.provider.kind !== "yaci") return env.network;

  let slotLengthMs = 1000;
  let epochLength = 432000;
  let magic: number | undefined;
  try {
    const genesis = await provider.get("genesis");
    if (Number(genesis?.slot_length) > 0) slotLengthMs = Number(genesis.slot_length) * 1000;
    if (Number(genesis?.epoch_length) > 0) epochLength = Number(genesis.epoch_length);
    if (Number.isSafeInteger(genesis?.network_magic)) magic = genesis.network_magic;
  } catch {
    // No genesis endpoint (Yaci Store): keep the devnet default of 1 s slots.
  }
  const block = await provider.get("blocks/latest");
  const slot = Number(block?.slot);
  const time = Number(block?.time);
  if (!Number.isFinite(slot) || !Number.isFinite(time)) {
    throw new Error("The devnet returned no latest block to derive its slot timing");
  }
  return customNetwork({
    name: "devnet",
    magic,
    systemStart: time * 1000 - slot * slotLengthMs,
    slotLengthMs,
    epochLength,
  });
}

/**
 * Where `settings-init` persists the Settings deployment it launches: a
 * devnet's, or your own on a public network. It names public chain data (a
 * seed UTxO and a key hash); it is per network, and a reset devnet needs a
 * fresh `just settings-init`.
 */
export const DEPLOYMENT_FILE = "settings.json";

/**
 * The Settings deployment to use: the one in `settings.json` when there is
 * one, else the published deployment of the network (see ./deployments.ts).
 * A local devnet has no published deployment.
 */
export function loadDeployment(
  env?: NodeEnv,
  path = DEPLOYMENT_FILE,
): SettingsDeployment | null {
  if (existsSync(path)) {
    return JSON.parse(readFileSync(path, "utf-8")) as SettingsDeployment;
  }
  if (env === undefined || env.provider.kind === "yaci") return null;
  return DEPLOYMENTS[env.network] ?? null;
}

export function saveDeployment(
  deployment: SettingsDeployment,
  path = DEPLOYMENT_FILE,
): void {
  writeFileSync(path, `${JSON.stringify(deployment, null, 2)}\n`);
}

/**
 * Wire up a provider (devnet or public, per the environment) and a
 * mnemonic-backed MeshWallet. The wallet is initialized and ready to use.
 */
export async function createWalletFromEnv(env: NodeEnv): Promise<{
  wallet: MeshWallet;
  provider: NodeProvider;
}> {
  // The wallet and the protocol share this one provider object on purpose:
  // MeshWallet reads its UTxOs through the provider's shared cache (kept for
  // 10 s), and a submit clears that cache, so the next build sees the UTxOs
  // the last one spent as gone.
  const provider = createProvider(env.provider);
  const wallet = new MeshWallet({
    networkId: env.networkId,
    fetcher: provider,
    submitter: provider,
    key: { type: "mnemonic", words: env.mnemonic },
  });
  await wallet.init();
  return { wallet, provider };
}

/**
 * Wire up the provider, the wallet, the Settings instance in `deployment`, and
 * the protocol bound to it. Backend convenience; a frontend calls `connect`
 * directly with its own wallet.
 */
export async function connectFromEnv(options: {
  env: NodeEnv;
  deployment: SettingsDeployment;
}): Promise<
  Moonrocks & {
    settings: ProtocolSettings;
    wallet: MeshWallet;
    provider: NodeProvider;
  }
> {
  const { env, deployment } = options;
  const { wallet, provider } = await createWalletFromEnv(env);
  const network = await resolveNetwork(env, provider);

  const settings = new ProtocolSettings({ provider, wallet, network, deployment });
  const moonrocks = connect({ provider, wallet, network, settings: settings.ref });
  return { ...moonrocks, settings, wallet, provider };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until a submitted tx is on chain (its outputs are queryable). Indexers
 * return 404 for a not-yet-included tx, so errors are retried. With `address`,
 * also wait until that address lists the tx's outputs: a public indexer can
 * serve a tx before its address index catches up, and the next command would
 * see a stale wallet.
 */
export async function waitForTx(
  provider: NodeProvider,
  txHash: string,
  address?: string,
  timeoutMs = 300_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (
        (await provider.fetchUTxOs(txHash)).length > 0 &&
        (address === undefined ||
          (await provider.fetchAddressUTxOs(address)).some((u) => u.input.txHash === txHash))
      )
        return;
    } catch {
      // not indexed yet
    }
    await wait(2000);
  }
  throw new Error(`tx ${txHash} was not confirmed in time`);
}

/**
 * Wait until the chain (its latest block) reaches `time` (POSIX ms), so a
 * validity range starting there is accepted.
 */
export async function waitUntil(
  provider: NodeProvider,
  time: number,
  timeoutMs = 600_000,
): Promise<void> {
  const ms = time - Date.now();
  if (ms > 0) await wait(ms);
  const deadline = Date.now() + timeoutMs;
  while ((await chainTime(provider)) < time) {
    if (Date.now() > deadline) throw new Error("the chain did not advance in time");
    await wait(2000);
  }
}

/**
 * On a local Yaci devnet, fund an address from the built-in faucet so a fresh
 * wallet has something to spend. No-op on a public network (fund the wallet
 * from the network's faucet there). Requires YACI_ADMIN_URL to have been
 * published to ../.env by the devnet's `just dev`.
 *
 * `ada` is the amount in **ADA** (Yaci's topup unit), not lovelace.
 */
export async function topupOnDevnet(
  provider: NodeProvider,
  address: string,
  ada: string,
): Promise<boolean> {
  if (provider instanceof YaciProvider) {
    await provider.addressTopup(address, ada);
    return true;
  }
  return false;
}
