import { appendFileSync, existsSync, readFileSync } from "node:fs";

import { type BuiltTx, hexToString, MeshWallet } from "@meshsdk/core";

import {
  ADA,
  type AssetId,
  assetOf,
  DEMO_TOKEN,
  demoAsset,
  getBundledValidators,
  hasBundledBlueprint,
  isAda,
  launchSettings,
  mintDemoTokens,
  type Order,
  type ProtocolParams,
  type ProtocolScripts,
  type Series,
  unitOf,
  valueOf,
} from "./index.js";
import {
  connectFromEnv,
  createWalletFromEnv,
  DEPLOYMENT_FILE,
  loadDeployment,
  loadEnv,
  type NodeEnv,
  resolveNetwork,
  saveDeployment,
  topupOnDevnet,
  waitForTx,
  waitUntil,
} from "./node.js";

// Runnable entry point for `just dev` / `npm start` and every protocol command.
// It submits real transactions when the blueprint is bundled and the wallet is
// configured, and degrades to guidance otherwise. The blueprint is bundled from
// ../blueprint/plutus.json before this runs (the npm "pre" hooks call
// scripts/bundle-blueprint.mjs).
//
// Quantities are in base units: ada and tUSD have 6 decimals, so 1 ADA is
// 1000000. An asset is `ada`, `tusd` (the demo token), or a unit in hex
// (policy id followed by the asset name).

const USAGE = `Usage: npx tsx src/cli.ts <command>

  status                                   blueprint, wallet, Settings, addresses
  wallet                                   create a wallet in .env.local / show it
  settings-init [applyDelayMs]             launch your own Settings instance
  settings-set key=value ...               propose + apply: paused, writeFeeBps,
                                           tradeFeeBps, treasury
  pause | unpause                          shortcuts for settings-set paused=...
  faucet <amount> [ticker]                 mint demo tokens (default tUSD)

  write <underlying> <strike> <underlyingPerOption> <strikePerOption> <expiry> <amount>
                                           open a vault; expiry: +30m, +2h, +7d or a date
  vaults                                   list the open vaults
  exercise <series> <amount>               burn options, pay the strike, take the underlying
  retire <series> <amount> [--take-strike] the writer burns unsold options
  reclaim <series>                         the writer closes an expired vault

  sell <series|asset> <amount> <ask> <unitPrice>
                                           put option tokens (or any token) up for sale
  orders [series|asset]                    list the open orders
  buy <txHash#index> <amount>              fill an order, in part or in full
  cancel <txHash#index>                    the seller withdraws an order`;

// --------------------------------- formatting --------------------------------

function assetLabel(asset: AssetId, scripts: ProtocolScripts): string {
  if (isAda(asset)) return "lovelace";
  if (asset.policyId === scripts.demoPolicyId) return hexToString(asset.assetName);
  if (asset.policyId === scripts.optionPolicyId) return `option ${asset.assetName.slice(2, 14)}…`;
  return `${asset.policyId.slice(0, 8)}….${asset.assetName}`;
}

function parseAsset(text: string, scripts: ProtocolScripts): AssetId {
  const lower = text.toLowerCase();
  if (lower === "ada" || lower === "lovelace") return ADA;
  if (lower === DEMO_TOKEN.toLowerCase()) return demoAsset(scripts);
  // A series: its option token.
  if (/^[0-9a-f]{56}$/.test(lower)) {
    return { policyId: scripts.optionPolicyId, assetName: `6f${lower}` };
  }
  return assetOf(lower.replace(".", ""));
}

function parseAmount(name: string, text: string | undefined): bigint {
  if (text === undefined || !/^[0-9_]+$/.test(text)) {
    throw new Error(`${name} must be a whole number of base units, got "${text ?? ""}"`);
  }
  return BigInt(text.replaceAll("_", ""));
}

function parseExpiry(text: string, now: number): number {
  const relative = /^\+(\d+)([mhd])$/.exec(text);
  if (relative) {
    const unit = { m: 60_000, h: 3_600_000, d: 86_400_000 }[relative[2] as "m" | "h" | "d"];
    return now + Number(relative[1]) * unit;
  }
  const time = /^\d+$/.test(text) ? Number(text) : Date.parse(text);
  if (!Number.isFinite(time)) throw new Error(`Cannot read the expiry "${text}"`);
  return time;
}

function parseRef(text: string): { txHash: string; outputIndex: number } {
  const match = /^([0-9a-f]{64})#(\d+)$/.exec(text.toLowerCase());
  if (!match) throw new Error(`Expected an order as <txHash>#<index>, got "${text}"`);
  return { txHash: match[1]!, outputIndex: Number(match[2]) };
}

function printVault(vault: Series, scripts: ProtocolScripts): void {
  const { terms } = vault;
  console.log(`series ${terms.series}`);
  console.log(
    `  1 option: ${terms.underlyingPerOption} ${assetLabel(terms.underlying, scripts)}` +
      ` for ${terms.strikePerOption} ${assetLabel(terms.strike, scripts)}`,
  );
  console.log(`  expiry:      ${new Date(terms.expiry).toISOString()}`);
  console.log(`  outstanding: ${vault.outstanding} options`);
  console.log(
    `  holds:       ${vault.underlying} ${assetLabel(terms.underlying, scripts)}, ` +
      `${vault.strike} ${assetLabel(terms.strike, scripts)}`,
  );
  console.log(`  writer:      ${terms.writer.kind} ${terms.writer.hash}`);
}

function printOrder(order: Order, scripts: ProtocolScripts): void {
  const { terms } = order;
  console.log(`order ${order.ref.txHash}#${order.ref.outputIndex}`);
  console.log(
    `  ${order.available} x ${assetLabel(terms.offered, scripts)}` +
      ` at ${terms.unitPrice} ${assetLabel(terms.ask, scripts)} each`,
  );
  if (terms.offered.policyId === scripts.optionPolicyId) {
    console.log(`  series: ${terms.offered.assetName.slice(2)}`);
  }
  console.log(`  seller: ${terms.seller}`);
}

// ---------------------------------- plumbing ---------------------------------

function requireBlueprint(): void {
  if (!hasBundledBlueprint()) {
    throw new Error(
      "No blueprint bundled. Build on-chain first: just -f ../on-chain/Justfile build",
    );
  }
}

function requireEnv(): NodeEnv {
  requireBlueprint();
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. See .env.example.`,
    );
  }
  return env.env;
}

async function open() {
  const env = requireEnv();
  const deployment = loadDeployment(env);
  if (deployment === null) {
    throw new Error(
      `No Settings instance for this network (${DEPLOYMENT_FILE} missing). ` +
        "Launch one first: npx tsx src/cli.ts settings-init",
    );
  }
  const session = await connectFromEnv({ env, deployment });
  const address = await session.wallet.getChangeAddress();
  /** Sign with the wallet, submit, and wait until the chain shows it. */
  const send = async (built: BuiltTx, what: string): Promise<string> => {
    await built.sign();
    await built.submit();
    console.log(`${what}`);
    console.log(`  tx: ${built.txHash}`);
    await waitForTx(session.provider, built.txHash, address);
    return built.txHash;
  };
  return { ...session, env, address, send, scripts: session.protocol.scripts };
}

async function requireVault(session: Awaited<ReturnType<typeof open>>, series: string) {
  const vault = await session.vaults.find(series.toLowerCase());
  if (vault === undefined) throw new Error(`No open vault for series ${series}`);
  return vault;
}

async function requireOrder(session: Awaited<ReturnType<typeof open>>, text: string) {
  const ref = parseRef(text);
  const order = (await session.market.list()).find(
    (o) => o.ref.txHash === ref.txHash && o.ref.outputIndex === ref.outputIndex,
  );
  if (order === undefined) throw new Error(`No open order at ${text}`);
  return order;
}

// ---------------------------------- commands ---------------------------------

async function printStatus(): Promise<void> {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log("Build the on-chain component first:  just -f ../on-chain/Justfile build");
    return;
  }
  const validators = getBundledValidators();
  console.log("Bundled on-chain blueprint:");
  console.log(`  option (mint + spend): ${validators.option.length / 2} bytes`);
  console.log(`  market (spend):        ${validators.market.length / 2} bytes`);
  console.log("");

  const env = loadEnv();
  if (!env.ok) {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
    return;
  }
  console.log(`Network: ${env.env.network} via ${env.env.provider.kind}`);
  const deployment = loadDeployment(env.env);
  if (deployment === null) {
    console.log("No Settings instance yet; launch one with:");
    console.log("  npx tsx src/cli.ts settings-init");
    return;
  }
  const session = await connectFromEnv({ env: env.env, deployment });
  const { scripts } = session.protocol;
  console.log(`Wallet:  ${await session.wallet.getChangeAddress()}`);
  console.log("");
  console.log(`Settings NFT:     ${session.settings.ref.policyId}${session.settings.ref.tokenName}`);
  console.log(`Settings address: ${session.settings.ref.address}`);
  console.log(`Option policy id: ${scripts.optionPolicyId}`);
  console.log(`Vault address:    ${session.protocol.builder.scriptAddress(scripts.option)}`);
  console.log(`Market address:   ${scripts.marketAddress}`);
  console.log(`Demo policy id:   ${scripts.demoPolicyId}`);
  console.log("");
  try {
    const state = await session.settings.read();
    const show = (p: ProtocolParams) =>
      `paused=${p.paused} writeFeeBps=${p.writeFeeBps} tradeFeeBps=${p.tradeFeeBps} treasury=${p.treasury}`;
    console.log(`Settings: ${show(state.params)}`);
    if (state.pending) {
      const at = new Date(state.pending.applyAfter).toISOString();
      console.log(`  pending (apply after ${at}): ${show(state.pending.params)}`);
    }
  } catch (err) {
    console.log(err instanceof Error ? err.message : String(err));
  }
}

/** Create a throwaway wallet in .env.local when none is configured; show it. */
async function walletCommand(): Promise<void> {
  const file = ".env.local";
  loadEnv();
  if (!(process.env.MNEMONIC ?? "").trim()) {
    const words = MeshWallet.brew() as string[];
    const prefix = existsSync(file) && !readFileSync(file, "utf-8").endsWith("\n") ? "\n" : "";
    appendFileSync(file, `${prefix}MNEMONIC=${words.join(" ")}\n`);
    process.env.MNEMONIC = words.join(" ");
    console.log(`Created a new wallet; its seed phrase is in ${file} (gitignored).`);
  }
  const env = loadEnv();
  if (!env.ok) throw new Error(`Missing required configuration: ${env.missing.join(", ")}`);
  const { wallet, provider } = await createWalletFromEnv(env.env);
  const address = await wallet.getChangeAddress();
  console.log(`Network: ${env.env.network} via ${env.env.provider.kind}`);
  console.log(`Address: ${address}`);
  const total = valueOf((await provider.fetchAddressUTxOs(address)).flatMap((u) => u.output.amount));
  for (const [unit, quantity] of Object.entries(total)) console.log(`  ${quantity} ${unit}`);
  if (total.lovelace === 0n && env.env.provider.kind !== "yaci") {
    console.log("Fund it from the faucet: https://docs.cardano.org/cardano-testnets/tools/faucet");
  }
}

async function settingsInit(applyDelay: number): Promise<void> {
  const env = requireEnv();
  const { wallet, provider } = await createWalletFromEnv(env);

  // On a local devnet, top the wallet up from the faucet so a fresh wallet has
  // funds + collateral. Amount is in ADA. No-op on a public network.
  const address = await wallet.getChangeAddress();
  if (await topupOnDevnet(provider, address, "10000")) {
    console.log(`Funded ${address.slice(0, 20)}… from the devnet faucet.`);
  }

  const { built, deployment, params } = await launchSettings({
    provider,
    wallet,
    network: await resolveNetwork(env, provider),
    applyDelay,
  });
  await built.sign();
  await built.submit();
  await waitForTx(provider, built.txHash, address);
  saveDeployment(deployment);

  console.log("Settings launched:");
  console.log(`  writeFeeBps=${params.writeFeeBps} tradeFeeBps=${params.tradeFeeBps}`);
  console.log(`  treasury=${params.treasury}`);
  console.log(`  tx: ${built.txHash}`);
  console.log(`  saved to ${DEPLOYMENT_FILE}; the option and market scripts are bound to it.`);
}

function parseChange(args: string[]): Partial<ProtocolParams> {
  const change: Partial<ProtocolParams> = {};
  for (const arg of args) {
    const [key, value] = arg.split("=", 2);
    if (value === undefined) throw new Error(`Expected key=value, got "${arg}"`);
    switch (key) {
      case "paused":
        if (value !== "true" && value !== "false") throw new Error("paused is true or false");
        change.paused = value === "true";
        break;
      case "writeFeeBps":
      case "tradeFeeBps": {
        const bps = Number(value);
        if (!Number.isSafeInteger(bps) || bps < 0) throw new Error(`${key} is a whole number`);
        change[key] = bps;
        break;
      }
      case "treasury":
        change.treasury = value;
        break;
      default:
        throw new Error(`Unknown setting "${key}"`);
    }
  }
  if (Object.keys(change).length === 0) throw new Error("usage: settings-set key=value ...");
  return change;
}

async function settingsSet(change: Partial<ProtocolParams>): Promise<void> {
  const session = await open();
  const state = await session.settings.read();

  let applyAfter: number;
  if (state.pending) {
    applyAfter = state.pending.applyAfter;
    console.log("A proposal is already pending; applying it.");
  } else {
    // The settings validator rejects a proposal that doesn't change the value.
    const same = (Object.keys(change) as (keyof ProtocolParams)[]).every(
      (key) => state.params[key] === change[key],
    );
    if (same) {
      console.log("The Settings already hold these values; nothing to do.");
      return;
    }
    const proposal = await session.settings.propose(change);
    await session.send(proposal.built, "Proposed the new parameters.");
    applyAfter = proposal.applyAfter;
  }

  console.log(`Waiting until ${new Date(applyAfter).toISOString()} to apply…`);
  await waitUntil(session.provider, applyAfter);
  await session.send(await session.settings.apply(), "Applied.");
}

async function faucet(amount: bigint, ticker: string): Promise<void> {
  const session = await open();
  if (await topupOnDevnet(session.provider, session.address, "10000")) {
    console.log(`Funded ${session.address.slice(0, 20)}… from the devnet faucet.`);
  }
  await session.send(
    await mintDemoTokens(session.protocol, amount, ticker),
    `Minted ${amount} ${ticker}.`,
  );
  console.log(`  unit: ${unitOf(demoAsset(session.scripts, ticker))}`);
}

async function write(args: string[]): Promise<void> {
  if (args.length < 6) {
    throw new Error(
      "usage: write <underlying> <strike> <underlyingPerOption> <strikePerOption> <expiry> <amount>",
    );
  }
  const session = await open();
  const { built, series, fee, terms } = await session.vaults.write({
    underlying: parseAsset(args[0]!, session.scripts),
    strike: parseAsset(args[1]!, session.scripts),
    underlyingPerOption: parseAmount("underlyingPerOption", args[2]),
    strikePerOption: parseAmount("strikePerOption", args[3]),
    expiry: parseExpiry(args[4]!, await session.protocol.now()),
    amount: parseAmount("amount", args[5]),
  });
  await session.send(built, `Wrote ${args[5]} options.`);
  console.log(`  series: ${series}`);
  console.log(`  option: ${unitOf(session.vaults.optionAsset(series))}`);
  console.log(`  expiry: ${new Date(terms.expiry).toISOString()}`);
  console.log(`  fee:    ${fee} ${assetLabel(terms.underlying, session.scripts)}`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case "status":
      await printStatus();
      break;
    case "help":
    case "--help":
      console.log(USAGE);
      break;
    case "wallet":
      await walletCommand();
      break;
    case "settings-init": {
      const delay = Number(args[0] ?? "0");
      if (!Number.isSafeInteger(delay) || delay < 0) {
        throw new Error("usage: settings-init [applyDelayMs]");
      }
      await settingsInit(delay);
      break;
    }
    case "settings-set":
      await settingsSet(parseChange(args));
      break;
    case "pause":
      await settingsSet({ paused: true });
      break;
    case "unpause":
      await settingsSet({ paused: false });
      break;
    case "faucet":
      await faucet(parseAmount("amount", args[0]), args[1] ?? DEMO_TOKEN);
      break;
    case "write":
      await write(args);
      break;
    case "vaults": {
      const session = await open();
      const vaults = await session.vaults.list();
      if (vaults.length === 0) console.log("No open vaults.");
      for (const vault of vaults) printVault(vault, session.scripts);
      break;
    }
    case "exercise": {
      if (args.length < 2) throw new Error("usage: exercise <series> <amount>");
      const session = await open();
      const amount = parseAmount("amount", args[1]);
      const built = await session.vaults.exercise(await requireVault(session, args[0]!), amount);
      await session.send(built, `Exercised ${amount} options.`);
      break;
    }
    case "retire": {
      if (args.length < 2) throw new Error("usage: retire <series> <amount> [--take-strike]");
      const session = await open();
      const amount = parseAmount("amount", args[1]);
      const built = await session.vaults.retire(await requireVault(session, args[0]!), amount, {
        takeStrike: args.includes("--take-strike"),
      });
      await session.send(built, `Retired ${amount} options.`);
      break;
    }
    case "reclaim": {
      if (args.length < 1) throw new Error("usage: reclaim <series>");
      const session = await open();
      const built = await session.vaults.reclaim(await requireVault(session, args[0]!));
      await session.send(built, "Reclaimed the vault.");
      break;
    }
    case "sell": {
      if (args.length < 4) throw new Error("usage: sell <series|asset> <amount> <ask> <unitPrice>");
      const session = await open();
      const built = await session.market.sell({
        offered: parseAsset(args[0]!, session.scripts),
        amount: parseAmount("amount", args[1]),
        ask: parseAsset(args[2]!, session.scripts),
        unitPrice: parseAmount("unitPrice", args[3]),
      });
      const txHash = await session.send(built, "Order placed.");
      console.log(`  order: ${txHash}#${built.outputs.find((o) => o.label === "order")!.outputIndex}`);
      break;
    }
    case "orders": {
      const session = await open();
      const orders = await session.market.list(
        args[0] === undefined ? undefined : parseAsset(args[0], session.scripts),
      );
      if (orders.length === 0) console.log("No open orders.");
      for (const order of orders) printOrder(order, session.scripts);
      break;
    }
    case "buy": {
      if (args.length < 2) throw new Error("usage: buy <txHash#index> <amount>");
      const session = await open();
      const order = await requireOrder(session, args[0]!);
      const amount = parseAmount("amount", args[1]);
      const { cost, fee } = await session.market.quote(order, amount);
      await session.send(await session.market.buy(order, amount), `Bought ${amount}.`);
      const ask = assetLabel(order.terms.ask, session.scripts);
      console.log(`  paid: ${cost} ${ask} to the seller, ${fee} ${ask} in fees`);
      break;
    }
    case "cancel": {
      if (args.length < 1) throw new Error("usage: cancel <txHash#index>");
      const session = await open();
      const built = await session.market.cancel(await requireOrder(session, args[0]!));
      await session.send(built, "Order cancelled.");
      break;
    }
    default:
      throw new Error(`Unknown command "${command}".\n\n${USAGE}`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
