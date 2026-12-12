import {
  BlockfrostProvider,
  type BuiltTx,
  KoiosProvider,
  MeshWallet,
  type NetworkInput,
  type TxWallet,
} from "@meshsdk/core";
import {
  ADA,
  type ChainProvider,
  connect,
  demoAsset,
  launchSettings,
  mintDemoTokens,
  type Moonrocks,
  paymentKeyHash,
  ProtocolSettings,
  type SettingsDeployment,
} from "moonrocks-off-chain";
import { Emulator } from "moonrocks-off-chain/testing";

import { BLOCKFROST_PROJECT_ID, chainApi, liveDeployment, NETWORK } from "./config.js";

// A session is the protocol as the person in front of the screen uses it: a
// chain, a Settings instance and (maybe) a wallet. Two kinds:
//
//   - live: a public network (preprod by default) through Blockfrost or Koios,
//     with a CIP-30 wallet extension or a throwaway wallet kept in this browser;
//   - sandbox: a chain in memory, in this tab, running the same validators
//     through the same library. Nothing to install, nothing to fund.

export type Mode = "live" | "sandbox";

export type Session = {
  mode: Mode;
  provider: ChainProvider;
  moonrocks: Moonrocks;
  /** Reads the Settings; builds governance transactions for whoever holds the key. */
  settings: ProtocolSettings;
  deployment: SettingsDeployment;
  /** The connected wallet's address, payment key hash and name; null when read-only. */
  address: string | null;
  keyHash: string | null;
  walletName: string | null;
  /** Whether the connected wallet holds the key that may change the Settings. */
  governs: boolean;
};

const UNIT = 1_000_000n;
const HOUR = 3_600_000;

/** Stands in for a wallet until one is connected: reading the chain needs none. */
const NO_WALLET: TxWallet = {
  getChangeAddress: async () => {
    throw new Error("Connect a wallet first");
  },
};

function bind(
  mode: Mode,
  provider: ChainProvider,
  network: NetworkInput,
  deployment: SettingsDeployment,
  wallet: TxWallet,
  who: { address: string; name: string } | null,
  settings?: ProtocolSettings,
): Session {
  const own = settings ?? new ProtocolSettings({ provider, wallet, network, deployment });
  const keyHash = who === null ? null : paymentKeyHash(who.address);
  return {
    mode,
    provider,
    moonrocks: connect({ provider, wallet, network, settings: own.ref }),
    settings: own,
    deployment,
    address: who?.address ?? null,
    keyHash,
    walletName: who?.name ?? null,
    governs: settings !== undefined || (keyHash !== null && keyHash === deployment.authKeyHash),
  };
}

// ------------------------------------ live -----------------------------------

let liveProvider: ChainProvider | undefined;

/** One provider for the whole tab: a wallet's UTxO cache is cleared by its submits. */
function provider(): ChainProvider {
  if (liveProvider === undefined) {
    if (BLOCKFROST_PROJECT_ID !== "") {
      liveProvider = new BlockfrostProvider(BLOCKFROST_PROJECT_ID);
    } else {
      // By URL: the page's own ./chain/, forwarded to a provider (see config.ts).
      const { url, dialect } = chainApi();
      liveProvider = dialect === "blockfrost" ? new BlockfrostProvider(url) : new KoiosProvider(url);
    }
  }
  return liveProvider;
}

export const providerName = BLOCKFROST_PROJECT_ID !== "" ? "Blockfrost" : "Koios";

export type WalletChoice = { kind: "extension"; id: string } | { kind: "burner" };

export type ExtensionInfo = { id: string; name: string; icon: string };

/** The CIP-30 wallet extensions this browser has. */
export function listExtensions(): ExtensionInfo[] {
  const injected = window.cardano ?? {};
  const seen = new Set<string>();
  const found: ExtensionInfo[] = [];
  for (const id of Object.keys(injected)) {
    const entry = injected[id];
    if (
      entry === undefined ||
      entry === null ||
      typeof entry.enable !== "function" ||
      typeof entry.name !== "string" ||
      typeof entry.apiVersion !== "string" ||
      seen.has(entry.name)
    ) {
      continue;
    }
    seen.add(entry.name);
    found.push({ id, name: entry.name, icon: entry.icon });
  }
  return found.sort((a, b) => a.name.localeCompare(b.name));
}

const BURNER_KEY = `moonrocks.burner.${NETWORK}`;

/**
 * A throwaway wallet for test networks, its seed phrase kept in this browser's
 * local storage. Anyone with this browser profile can spend from it: fine for
 * faucet funds, never for real ones (it is refused on mainnet).
 */
async function burnerWallet(): Promise<MeshWallet> {
  if (NETWORK === "mainnet") throw new Error("The demo wallet is for test networks only");
  let words = (localStorage.getItem(BURNER_KEY) ?? "").split(" ").filter(Boolean);
  if (words.length < 12) {
    const brewed = MeshWallet.brew();
    words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    localStorage.setItem(BURNER_KEY, words.join(" "));
  }
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider(),
    submitter: provider(),
    key: { type: "mnemonic", words },
  });
  await wallet.init();
  return wallet;
}

/** Forget the demo wallet's seed phrase. Whatever it holds is lost. */
export function forgetBurner(): void {
  localStorage.removeItem(BURNER_KEY);
}

export function hasBurner(): boolean {
  return (localStorage.getItem(BURNER_KEY) ?? "") !== "";
}

/**
 * The live session, read-only until a wallet is chosen. Null when the protocol
 * has no Settings instance on this network yet.
 */
export async function liveSession(choice?: WalletChoice): Promise<Session | null> {
  const deployment = liveDeployment();
  if (deployment === undefined) return null;
  if (choice === undefined) {
    return bind("live", provider(), NETWORK, deployment, NO_WALLET, null);
  }

  let wallet: TxWallet;
  let name: string;
  if (choice.kind === "burner") {
    wallet = await burnerWallet();
    name = "Demo wallet";
  } else {
    const extension = window.cardano?.[choice.id];
    if (extension === undefined) throw new Error("That wallet extension is gone");
    const api = await extension.enable();
    const expected = NETWORK === "mainnet" ? 1 : 0;
    if ((await api.getNetworkId()) !== expected) {
      throw new Error(`Switch ${extension.name} to ${NETWORK} and connect again`);
    }
    wallet = api;
    name = extension.name;
  }
  const session = bind("live", provider(), NETWORK, deployment, wallet, null);
  // The builder reads the change address in bech32, whatever the wallet speaks.
  const { changeAddress } = await session.moonrocks.protocol.payer();
  return bind("live", provider(), NETWORK, deployment, wallet, { address: changeAddress, name });
}

// ----------------------------------- sandbox ---------------------------------

export type SandboxActor = { name: string; role: string; wallet: MeshWallet; address: string };

export type Sandbox = {
  chain: Emulator;
  deployment: SettingsDeployment;
  /** The governance key's view of the Settings: in the sandbox, you hold it. */
  admin: ProtocolSettings;
  treasury: string;
  actors: SandboxActor[];
};

async function send(built: BuiltTx): Promise<void> {
  await built.sign();
  await built.submit();
}

/**
 * A fresh chain with the protocol launched and a market already going: Bob has
 * written a call and a put and listed them, and Alice (you, at first) holds
 * ada and demo tUSD to trade with. Every step is a real transaction, built by
 * the library and checked by the validators, in this tab.
 */
export async function bootSandbox(progress: (step: string) => void): Promise<Sandbox> {
  const chain = new Emulator(Date.now());
  const network = chain.config;

  progress("Launching the Settings instance");
  const governor = await chain.wallet();
  const input = { provider: chain, wallet: governor.wallet, network };
  const launch = await launchSettings({ ...input, applyDelay: 0 });
  await send(launch.built);
  const admin = new ProtocolSettings({ ...input, deployment: launch.deployment });

  const actor = async (name: string, role: string): Promise<SandboxActor & Moonrocks> => {
    const { wallet, address } = await chain.wallet();
    return {
      name,
      role,
      wallet,
      address,
      ...connect({ provider: chain, wallet, network, settings: admin.ref }),
    };
  };
  const alice = await actor("Alice", "trader");
  const bob = await actor("Bob", "option writer");
  const tusd = demoAsset(alice.protocol.scripts);

  progress("Minting demo tUSD from the faucet policy");
  await send(await mintDemoTokens(alice.protocol, 1_000n * UNIT));
  await send(await mintDemoTokens(bob.protocol, 5_000n * UNIT));

  progress("Bob writes 20 covered calls on ADA");
  const call = await bob.vaults.write({
    underlying: ADA,
    strike: tusd,
    underlyingPerOption: 100n * UNIT,
    strikePerOption: 50n * UNIT,
    expiry: chain.now + 7 * 24 * HOUR,
    amount: 20n,
  });
  await send(call.built);

  progress("Bob writes 20 cash-secured puts on ADA");
  const put = await bob.vaults.write({
    underlying: tusd,
    strike: ADA,
    underlyingPerOption: 40n * UNIT,
    strikePerOption: 100n * UNIT,
    expiry: chain.now + 3 * 24 * HOUR,
    amount: 20n,
  });
  await send(put.built);

  progress("Bob lists both on the market");
  await send(
    await bob.market.sell({
      offered: bob.vaults.optionAsset(call.series),
      amount: 15n,
      ask: ADA,
      unitPrice: 4n * UNIT,
    }),
  );
  await send(
    await bob.market.sell({
      offered: bob.vaults.optionAsset(put.series),
      amount: 20n,
      ask: ADA,
      unitPrice: 2_500_000n,
    }),
  );

  const plain = ({ name, role, wallet, address }: SandboxActor): SandboxActor => ({
    name,
    role,
    wallet,
    address,
  });
  return {
    chain,
    deployment: launch.deployment,
    admin,
    treasury: governor.address,
    actors: [plain(alice), plain(bob)],
  };
}

/** The sandbox as one of its actors sees it. */
export function sandboxSession(sandbox: Sandbox, actorIndex: number): Session {
  const actor = sandbox.actors[actorIndex] ?? sandbox.actors[0]!;
  return bind(
    "sandbox",
    sandbox.chain,
    sandbox.chain.config,
    sandbox.deployment,
    actor.wallet,
    { address: actor.address, name: actor.name },
    sandbox.admin,
  );
}
