import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, MeshWallet, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  ADA,
  connect,
  demoAsset,
  hasBundledBlueprint,
  launchSettings,
  mintDemoTokens,
  type Moonrocks,
  ProtocolSettings,
  quantityOf,
  valueOf,
} from "./index.js";
import { resolveNetwork, waitForTx, waitUntil } from "./node.js";

// End-to-end integration test against a real local devnet (Yaci DevKit): launch
// a Settings instance, write a covered call, sell it on the market, fill the
// order, exercise, cancel, retire, pause, and reclaim the vault after expiry.
// It is gated so it runs ONLY when a devnet is available and the on-chain
// blueprint has been built:
//
//   - INDEXER_URL: written to ../.env by `just -f devnet/Justfile dev`, or
//     exported by the devnet component's ephemeral `just test`.
//   - a bundled blueprint: produced by the on-chain `just build`.
//
// Otherwise it skips, so `just test` stays green with no devnet. The same flows
// (and many more) run on an in-memory chain in protocol.test.ts, with no
// devnet at all.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && hasBundledBlueprint();

// When set (by the end-to-end CI smoke test), a skip is a failure, but only
// once a devnet is actually live (INDEXER_URL set).
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";

if (requireDevnet && indexerUrl !== "" && !hasBundledBlueprint()) {
  describe("Moonrocks on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error(
        "Devnet is live but no bundled blueprint: build the on-chain component first.",
      );
    });
  });
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const ADA_UNIT = 1_000_000n;

/** Poll `fn` until `ok(result)` or we run out of tries. */
async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 60,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

(canRun ? describe : describe.skip)("Moonrocks on a Yaci devnet", () => {
  it("runs a covered call from write to reclaim", async () => {
    const provider = new YaciProvider(indexerUrl, adminUrl);

    /**
     * Ask the devnet faucet for `ada` ADA. On a slow machine a top-up can fail
     * with HTTP 500 while the node catches up: try again for a while.
     */
    const topup = async (address: string, ada: string) => {
      for (let attempt = 1; ; attempt++) {
        try {
          await provider.addressTopup(address, ada);
          return;
        } catch (error) {
          if (attempt >= 12) throw error;
          await wait(5000);
        }
      }
    };

    /** A fresh throwaway wallet, funded by the devnet faucet. */
    const fresh = async () => {
      const brewed = MeshWallet.brew();
      const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
      const wallet = new MeshWallet({
        networkId: 0,
        fetcher: provider,
        submitter: provider,
        key: { type: "mnemonic", words },
      });
      await wallet.init();
      const address = await wallet.getChangeAddress();
      // A small UTxO usable as collateral + large ones to spend. NOTE: Yaci's
      // topup amount is in ADA, not lovelace.
      await topup(address, "10");
      await topup(address, "10000");
      await topup(address, "10000");
      await poll(
        () => provider.fetchAddressUTxOs(address),
        (utxos) => utxos.length >= 3,
      );
      return { wallet, address, words };
    };
    const balance = async (address: string) =>
      valueOf((await provider.fetchAddressUTxOs(address)).flatMap((u) => u.output.amount));

    const admin = await fresh();
    const writerWallet = await fresh();
    const holderWallet = await fresh();

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: admin.words,
      },
      provider,
    );

    /** Sign with the payer, submit, and wait until `address` sees the outputs. */
    const send = async (built: BuiltTx, address: string): Promise<string> => {
      await built.sign();
      await built.submit();
      await waitForTx(provider, built.txHash, address);
      return built.txHash;
    };

    // Launch the Settings instance: unpaused, 30 bps to write, 1% to trade,
    // fees to the admin.
    const settingsInput = { provider, wallet: admin.wallet, network };
    const launch = await launchSettings({ ...settingsInput, applyDelay: 0 });
    await send(launch.built, admin.address);
    const settings = new ProtocolSettings({ ...settingsInput, deployment: launch.deployment });
    expect((await settings.read()).params).toEqual({
      paused: false,
      writeFeeBps: 30,
      tradeFeeBps: 100,
      treasury: admin.address,
    });

    const bind = (wallet: MeshWallet): Moonrocks =>
      connect({ provider, wallet, network, settings: settings.ref });
    const writer = bind(writerWallet.wallet);
    const holder = bind(holderWallet.wallet);
    const tusd = demoAsset(writer.protocol.scripts);

    // The holder gets 100 tUSD from the faucet policy to pay strikes with.
    await send(await mintDemoTokens(holder.protocol, 100n * ADA_UNIT), holderWallet.address);

    // Write 20 calls: each buys 1 ADA for 0.5 tUSD, until 5 minutes from now.
    const expiry = (await writer.protocol.now()) + 300_000;
    const write = await writer.vaults.write({
      underlying: ADA,
      strike: tusd,
      underlyingPerOption: ADA_UNIT,
      strikePerOption: ADA_UNIT / 2n,
      expiry,
      amount: 20n,
    });
    const writeTx = await send(write.built, writerWallet.address);
    const option = writer.vaults.optionAsset(write.series);
    let vault = await writer.vaults.fromTx(writeTx);
    expect(vault, "the write tx should produce a vault").toBeDefined();
    expect(vault!.terms).toEqual(write.terms);
    expect(vault!.underlying).toBeGreaterThanOrEqual(22n * ADA_UNIT);
    expect(quantityOf(await balance(writerWallet.address), option)).toBe(20n);

    // Sell them at 2 ADA each; the holder takes 10.
    await send(
      await writer.market.sell({ offered: option, amount: 20n, ask: ADA, unitPrice: 2n * ADA_UNIT }),
      writerWallet.address,
    );
    const [order] = await holder.market.list(option);
    expect(order!.available).toBe(20n);
    await send(await holder.market.buy(order!, 10n), holderWallet.address);
    expect(quantityOf(await balance(holderWallet.address), option)).toBe(10n);
    const [rest] = await writer.market.list(option);
    expect(rest!.available).toBe(10n);

    // Exercise 4: 2 tUSD in, 4 ADA out.
    const exerciseTx = await send(
      await holder.vaults.exercise(vault!, 4n),
      holderWallet.address,
    );
    vault = await holder.vaults.fromTx(exerciseTx);
    expect(vault!.strike).toBe(2n * ADA_UNIT);
    expect(quantityOf(await balance(holderWallet.address), tusd)).toBe(98n * ADA_UNIT);

    // Paused: no new vaults, no fills (the scripts reject both builds)...
    // A short proposal window keeps the wait before applying short.
    const proposal = await settings.propose({ paused: true }, { ttlMs: 30_000 });
    await send(proposal.built, admin.address);
    await waitUntil(provider, proposal.applyAfter);
    await send(await settings.apply(), admin.address);
    expect((await settings.read()).params.paused).toBe(true);
    await expect(holder.market.buy(rest!, 1n)).rejects.toThrow(/paused/);
    await expect(
      writer.vaults.write({
        underlying: ADA,
        strike: tusd,
        underlyingPerOption: ADA_UNIT,
        strikePerOption: ADA_UNIT,
        expiry: expiry + 600_000,
        amount: 1n,
      }),
    ).rejects.toThrow(/paused/);

    // ...but nobody is locked in: exercise, cancel and retire still work.
    const exerciseAgain = await send(
      await holder.vaults.exercise(vault!, 1n),
      holderWallet.address,
    );
    vault = await holder.vaults.fromTx(exerciseAgain);
    await send(await writer.market.cancel(rest!), writerWallet.address);
    expect(await writer.market.list(option)).toEqual([]);
    const retireTx = await send(
      await writer.vaults.retire(vault!, 10n, { takeStrike: true }),
      writerWallet.address,
    );
    vault = await writer.vaults.fromTx(retireTx);
    expect(vault!.strike).toBe(0n);
    expect(quantityOf(await balance(writerWallet.address), tusd)).toBe(2_500_000n);

    // After expiry the writer takes the vault back and its NFT is burned.
    await expect(writer.vaults.reclaim(vault!)).rejects.toThrow(/not expired/);
    await waitUntil(provider, expiry + 5_000);
    const reclaimTx = await send(await writer.vaults.reclaim(vault!), writerWallet.address);
    expect(reclaimTx).toMatch(/^[0-9a-f]{64}$/);
    expect(await writer.vaults.fromTx(reclaimTx)).toBeUndefined();
  }, 900_000);
});
