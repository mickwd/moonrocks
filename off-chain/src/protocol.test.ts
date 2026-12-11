import {
  type BuiltTx,
  type MeshWallet,
  mint,
  output,
  referenceInput,
  spend,
  validity,
} from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import {
  ADA,
  adjust,
  type AssetId,
  connect,
  demoAsset,
  hasBundledBlueprint,
  launchSettings,
  MIN_DEPOSIT,
  mintDemoTokens,
  type Moonrocks,
  optionMint,
  optionName,
  orderAction,
  outRefData,
  type ProtocolParams,
  ProtocolSettings,
  quantityOf,
  seriesOf,
  unitOf,
  type Vault,
  vaultAction,
  vaultName,
} from "./index.js";
import { Emulator } from "./testing/emulator.js";

// The whole protocol, end to end, on a chain in memory: every transaction is
// built by the library, its scripts run by Mesh's local evaluator against the
// validators bundled from the blueprint, and applied to the emulator's UTxO
// set. No devnet is needed, so this runs wherever `just test` does; the devnet
// integration test repeats the main flow against a real node.
//
// The blueprint is bundled before tests run (the npm "pretest" hook), so these
// run only once the on-chain component has been built.
const bundled = hasBundledBlueprint();

const HOUR = 3_600_000;
const ADA_UNIT = 1_000_000n;

async function send(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

type Actor = Moonrocks & { wallet: MeshWallet; address: string };

/** A chain with a launched Settings instance and its admin. */
async function deploy(params: Partial<ProtocolParams> = {}) {
  const chain = new Emulator();
  const admin = await chain.wallet();
  const input = { provider: chain, wallet: admin.wallet, network: chain.config };
  const launch = await launchSettings({ ...input, applyDelay: 0, params });
  await send(launch.built);
  const settings = new ProtocolSettings({ ...input, deployment: launch.deployment });

  const actor = async (): Promise<Actor> => {
    const { wallet, address } = await chain.wallet();
    return {
      ...connect({ provider: chain, wallet, network: chain.config, settings: settings.ref }),
      wallet,
      address,
    };
  };
  /** Propose new parameters and apply them once the proposal's window closed. */
  const govern = async (change: Partial<ProtocolParams>) => {
    const proposal = await settings.propose(change);
    await send(proposal.built);
    chain.advance(proposal.applyAfter - chain.now + 1000);
    await send(await settings.apply());
  };
  return { chain, admin, settings, actor, govern, treasury: admin.address };
}

describe.runIf(bundled)("a covered call, from write to reclaim", () => {
  let world: Awaited<ReturnType<typeof deploy>>;
  let writer: Actor;
  let holder: Actor;
  let tusd: AssetId;
  let option: AssetId;
  let series: string;
  let expiry: number;
  const vault = async (): Promise<Vault> => (await writer.vaults.find(series))!;

  beforeAll(async () => {
    world = await deploy();
    writer = await world.actor();
    holder = await world.actor();
    tusd = demoAsset(holder.protocol.scripts);
    // The holder gets 1,000 tUSD from the faucet to pay strikes with.
    await send(await mintDemoTokens(holder.protocol, 1_000n * ADA_UNIT));
    expiry = world.chain.now + HOUR;
  }, 120_000);

  it("writes 100 calls: collateral locked, options minted, fee paid", async () => {
    const treasuryBefore = world.chain.balance(world.treasury).lovelace!;
    const write = await writer.vaults.write({
      underlying: ADA,
      strike: tusd,
      underlyingPerOption: ADA_UNIT, // 1 ADA
      strikePerOption: ADA_UNIT / 2n, // for 0.5 tUSD
      expiry,
      amount: 100n,
    });
    await send(write.built);
    series = write.series;
    option = writer.vaults.optionAsset(series);

    const written = await vault();
    expect(written.terms).toEqual(write.terms);
    expect(written.underlying).toBeGreaterThanOrEqual(100n * ADA_UNIT + MIN_DEPOSIT);
    expect(written.strike).toBe(0n);
    expect(quantityOf(world.chain.balance(writer.address), option)).toBe(100n);
    // 30 bps of 100 ADA, rounded up to what an output must hold.
    expect(write.fee).toBe(300_000n);
    expect(world.chain.balance(world.treasury).lovelace! - treasuryBefore).toBeGreaterThanOrEqual(
      write.fee,
    );
    // The vault carries the writer's stake credential, not a bare script address.
    expect(written.utxo.output.address).not.toBe(writer.protocol.scripts.marketAddress);
    expect(written.utxo.output.address.length).toBeGreaterThan(100);
  }, 120_000);

  it("lists the series with its outstanding options", async () => {
    const [listed, ...others] = await holder.vaults.list();
    expect(others).toEqual([]);
    expect(listed!.terms.series).toBe(series);
    expect(listed!.outstanding).toBe(100n);
    // The deposit is told apart from the ada collateral: 1 ADA per option.
    expect(listed!.deposit).toBeGreaterThanOrEqual(MIN_DEPOSIT);
    expect(listed!.collateral).toBe(100n * ADA_UNIT);
    expect(listed!.strikePaid).toBe(0n);
    expect((await holder.vaults.fromTx(listed!.utxo.input.txHash))!.terms.series).toBe(series);
  }, 120_000);

  it("sells the options: a partial fill pays the seller and the treasury", async () => {
    await send(
      await writer.market.sell({ offered: option, amount: 100n, ask: ADA, unitPrice: 3n * ADA_UNIT }),
    );
    const [order] = await holder.market.list(option);
    expect(order!.available).toBe(100n);
    expect(await holder.market.quote(order!, 40n)).toEqual({
      cost: 120n * ADA_UNIT,
      fee: 1_200_000n,
    });

    const sellerBefore = world.chain.balance(writer.address).lovelace!;
    const treasuryBefore = world.chain.balance(world.treasury).lovelace!;
    await send(await holder.market.buy(order!, 40n));

    expect(quantityOf(world.chain.balance(holder.address), option)).toBe(40n);
    expect(world.chain.balance(writer.address).lovelace! - sellerBefore).toBe(120n * ADA_UNIT);
    expect(world.chain.balance(world.treasury).lovelace! - treasuryBefore).toBe(1_200_000n);
    const [rest] = await holder.market.list(option);
    expect(rest!.available).toBe(60n);
    expect(rest!.terms).toEqual(order!.terms);
    expect(rest!.value.lovelace).toBe(order!.value.lovelace);
  }, 120_000);

  it("refuses to buy more than the order holds", async () => {
    const [order] = await holder.market.list(option);
    await expect(holder.market.buy(order!, 61n)).rejects.toThrow(/only has 60 left/);
  });

  it("exercises 10 options: strike in, underlying out, options burned", async () => {
    const before = await vault();
    const adaBefore = world.chain.balance(holder.address).lovelace!;
    const built = await holder.vaults.exercise(before, 10n);
    await send(built);

    const after = await vault();
    expect(after.underlying).toBe(before.underlying - 10n * ADA_UNIT);
    expect(after.strike).toBe(5n * ADA_UNIT);
    expect(after.terms).toEqual(before.terms);
    expect(after.utxo.output.address).toBe(before.utxo.output.address);
    const balance = world.chain.balance(holder.address);
    expect(quantityOf(balance, option)).toBe(30n);
    expect(quantityOf(balance, tusd)).toBe(995n * ADA_UNIT);
    expect(balance.lovelace! - adaBefore).toBe(10n * ADA_UNIT - built.fee);
    const [listed] = await holder.vaults.list();
    expect(listed!.outstanding).toBe(90n);
    expect(listed!.collateral).toBe(90n * ADA_UNIT);
    expect(listed!.strikePaid).toBe(5n * ADA_UNIT);
  }, 120_000);

  it("refuses to exercise options the vault does not back", async () => {
    await expect(holder.vaults.exercise(await vault(), 91n)).rejects.toThrow();
  }, 120_000);

  it("lets nobody but the seller cancel an order", async () => {
    const [order] = await holder.market.list(option);
    // The transaction names the seller's key as a required signer; the holder
    // cannot sign for it.
    await expect(send(await holder.market.cancel(order!))).rejects.toThrow();
    expect(await holder.market.list(option)).toHaveLength(1);
  }, 120_000);

  it("cancels the rest of the order back to the seller", async () => {
    const [order] = await writer.market.list(option);
    await send(await writer.market.cancel(order!));
    expect(await writer.market.list(option)).toEqual([]);
    expect(quantityOf(world.chain.balance(writer.address), option)).toBe(60n);
  }, 120_000);

  it("lets nobody but the writer retire options", async () => {
    await expect(send(await holder.vaults.retire(await vault(), 5n))).rejects.toThrow();
  }, 120_000);

  it("retires the 60 unsold options and takes the strike paid so far", async () => {
    const before = await vault();
    await send(await writer.vaults.retire(before, 60n, { takeStrike: true }));

    const after = await vault();
    expect(after.underlying).toBe(before.underlying - 60n * ADA_UNIT);
    expect(after.strike).toBe(0n);
    const balance = world.chain.balance(writer.address);
    expect(quantityOf(balance, option)).toBe(0n);
    expect(quantityOf(balance, tusd)).toBe(5n * ADA_UNIT);
    // 30 options are still out there, and still backed in full.
    expect((await writer.vaults.list())[0]!.outstanding).toBe(30n);
    expect(after.underlying).toBeGreaterThanOrEqual(30n * ADA_UNIT + MIN_DEPOSIT);
  }, 120_000);

  it("refuses to reclaim before the expiry", async () => {
    await expect(writer.vaults.reclaim(await vault())).rejects.toThrow(/not expired/);
  }, 120_000);

  it("refuses to exercise after the expiry", async () => {
    world.chain.advance(HOUR + 60_000);
    await expect(holder.vaults.exercise(await vault(), 1n)).rejects.toThrow(/expired/);
  }, 120_000);

  it("lets nobody but the writer reclaim", async () => {
    await expect(send(await holder.vaults.reclaim(await vault()))).rejects.toThrow();
  }, 120_000);

  it("reclaims the expired vault: everything back, the NFT burned", async () => {
    const before = await vault();
    const adaBefore = world.chain.balance(writer.address).lovelace!;
    const built = await writer.vaults.reclaim(before);
    await send(built);

    expect(await writer.vaults.find(series)).toBeUndefined();
    expect(await writer.vaults.list()).toEqual([]);
    expect(world.chain.balance(writer.address).lovelace! - adaBefore).toBe(
      before.value.lovelace! - built.fee,
    );
  }, 120_000);

  it("burns the options that expired worthless", async () => {
    await send(await holder.vaults.burn(series, 30n));
    expect(quantityOf(world.chain.balance(holder.address), option)).toBe(0n);
  }, 120_000);
});

describe.runIf(bundled)("a put priced in a token", () => {
  let world: Awaited<ReturnType<typeof deploy>>;
  let writer: Actor;
  let holder: Actor;
  let tusd: AssetId;

  beforeAll(async () => {
    world = await deploy();
    writer = await world.actor();
    holder = await world.actor();
    tusd = demoAsset(writer.protocol.scripts);
    await send(await mintDemoTokens(writer.protocol, 1_000n * ADA_UNIT));
    await send(await mintDemoTokens(holder.protocol, 1_000n * ADA_UNIT));
  }, 120_000);

  it("writes, sells out for tUSD, is exercised in full and reclaimed", async () => {
    // 50 puts: each sells 1 ADA to the vault for 0.5 tUSD.
    const write = await writer.vaults.write({
      underlying: tusd,
      strike: ADA,
      underlyingPerOption: ADA_UNIT / 2n,
      strikePerOption: ADA_UNIT,
      expiry: world.chain.now + HOUR,
      amount: 50n,
    });
    await send(write.built);
    const option = writer.vaults.optionAsset(write.series);
    const written = (await writer.vaults.find(write.series))!;
    expect(written.underlying).toBe(25n * ADA_UNIT);
    expect(written.value.lovelace).toBeGreaterThanOrEqual(MIN_DEPOSIT);
    // The fee is paid in the underlying: 30 bps of 25 tUSD.
    expect(write.fee).toBe(75_000n);
    expect(quantityOf(world.chain.balance(world.treasury), tusd)).toBe(75_000n);

    // The premium is asked in tUSD; the holder takes the whole order.
    await send(
      await writer.market.sell({ offered: option, amount: 50n, ask: tusd, unitPrice: 20_000n }),
    );
    const [order] = await holder.market.list(option);
    const sellerBefore = world.chain.balance(writer.address);
    await send(await holder.market.buy(order!, 50n));

    expect(await holder.market.list(option)).toEqual([]);
    const sellerAfter = world.chain.balance(writer.address);
    expect(quantityOf(sellerAfter, tusd) - quantityOf(sellerBefore, tusd)).toBe(1_000_000n);
    // Closing the order hands the ada locked with it back to the seller.
    expect(sellerAfter.lovelace! - sellerBefore.lovelace!).toBe(order!.value.lovelace);
    expect(quantityOf(world.chain.balance(world.treasury), tusd)).toBe(75_000n + 10_000n);

    // Exercise everything: 50 ADA in, 25 tUSD out.
    const holderBefore = quantityOf(world.chain.balance(holder.address), tusd);
    await send(await holder.vaults.exercise(written, 50n));
    const emptied = (await writer.vaults.find(write.series))!;
    expect(emptied.underlying).toBe(0n);
    expect(emptied.value.lovelace).toBe(written.value.lovelace! + 50n * ADA_UNIT);
    expect(quantityOf(world.chain.balance(holder.address), tusd) - holderBefore).toBe(
      25n * ADA_UNIT,
    );
    expect((await writer.vaults.list())[0]!.outstanding).toBe(0n);

    // After expiry the writer collects the strike.
    world.chain.advance(HOUR + 60_000);
    await send(await writer.vaults.reclaim(emptied));
    expect(await writer.vaults.list()).toEqual([]);
  }, 240_000);
});

describe.runIf(bundled)("governance", () => {
  it("pausing stops new vaults and fills, and nothing else", async () => {
    const world = await deploy();
    const writer = await world.actor();
    const holder = await world.actor();
    const tusd = demoAsset(writer.protocol.scripts);
    await send(await mintDemoTokens(holder.protocol, 100n * ADA_UNIT));

    const terms = {
      underlying: ADA,
      strike: tusd,
      underlyingPerOption: ADA_UNIT,
      strikePerOption: ADA_UNIT / 2n,
      expiry: world.chain.now + HOUR,
      amount: 20n,
    };
    const write = await writer.vaults.write(terms);
    await send(write.built);
    const option = writer.vaults.optionAsset(write.series);
    await send(
      await writer.market.sell({ offered: option, amount: 20n, ask: ADA, unitPrice: ADA_UNIT }),
    );
    await send(await holder.market.buy((await holder.market.list(option))[0]!, 10n));

    await world.govern({ paused: true });
    expect((await world.settings.read()).params.paused).toBe(true);

    await expect(writer.vaults.write(terms)).rejects.toThrow(/paused/);
    const [order] = await holder.market.list(option);
    await expect(holder.market.buy(order!, 5n)).rejects.toThrow(/paused/);

    // Holders and sellers are never locked in.
    const vault = (await holder.vaults.find(write.series))!;
    await send(await holder.vaults.exercise(vault, 10n));
    await send(await writer.market.cancel(order!));
    await send(await writer.vaults.retire((await writer.vaults.find(write.series))!, 10n));
    world.chain.advance(HOUR + 60_000);
    await send(await writer.vaults.reclaim((await writer.vaults.find(write.series))!));

    await world.govern({ paused: false });
    await send((await writer.vaults.write({ ...terms, expiry: world.chain.now + HOUR })).built);
  }, 240_000);

  it("charges the fees the Settings say, to the treasury they name", async () => {
    const world = await deploy();
    const writer = await world.actor();
    const holder = await world.actor();
    const treasury = await world.actor();
    await world.govern({ writeFeeBps: 100, tradeFeeBps: 250, treasury: treasury.address });

    const before = world.chain.balance(treasury.address).lovelace!;
    const write = await writer.vaults.write({
      underlying: ADA,
      strike: demoAsset(writer.protocol.scripts),
      underlyingPerOption: 10n * ADA_UNIT,
      strikePerOption: ADA_UNIT,
      expiry: world.chain.now + HOUR,
      amount: 100n,
    });
    await send(write.built);
    // 1% of 1,000 ADA.
    expect(write.fee).toBe(10n * ADA_UNIT);
    expect(world.chain.balance(treasury.address).lovelace! - before).toBe(10n * ADA_UNIT);

    const option = writer.vaults.optionAsset(write.series);
    await send(
      await writer.market.sell({ offered: option, amount: 100n, ask: ADA, unitPrice: ADA_UNIT }),
    );
    const [order] = await holder.market.list(option);
    expect(await holder.market.quote(order!, 100n)).toEqual({
      cost: 100n * ADA_UNIT,
      fee: 2_500_000n,
    });
    await send(await holder.market.buy(order!, 100n));
    expect(world.chain.balance(treasury.address).lovelace! - before).toBe(12_500_000n);
  }, 240_000);

  it("never charges more than the cap, whatever the Settings say", async () => {
    const world = await deploy({ writeFeeBps: 5_000 });
    const writer = await world.actor();
    const write = await writer.vaults.write({
      underlying: ADA,
      strike: demoAsset(writer.protocol.scripts),
      underlyingPerOption: 10n * ADA_UNIT,
      strikePerOption: ADA_UNIT,
      expiry: world.chain.now + HOUR,
      amount: 100n,
    });
    await send(write.built);
    // 3% of 1,000 ADA, not the 50% asked for.
    expect(write.fee).toBe(30n * ADA_UNIT);
  }, 120_000);
});

describe.runIf(bundled)("the option token", () => {
  it("is named after its series and lives under the option policy", async () => {
    const world = await deploy();
    const writer = await world.actor();
    const write = await writer.vaults.write({
      underlying: ADA,
      strike: demoAsset(writer.protocol.scripts),
      underlyingPerOption: ADA_UNIT,
      strikePerOption: ADA_UNIT,
      expiry: world.chain.now + HOUR,
      amount: 7n,
    });
    await send(write.built);
    const unit = writer.protocol.scripts.optionPolicyId + optionName(write.series);
    expect(unitOf(writer.vaults.optionAsset(write.series))).toBe(unit);
    expect(world.chain.balance(writer.address)[unit]).toBe(7n);
  }, 120_000);
});

// The library refuses most mistakes before it builds anything. These build the
// transactions by hand, past those checks, to show that the scripts themselves
// run on every build and are what says no.
describe.runIf(bundled)("the validators have the last word", () => {
  let world: Awaited<ReturnType<typeof deploy>>;
  let writer: Actor;
  let holder: Actor;
  let series: string;
  let option: AssetId;
  let vault: Vault;

  /** How a build fails when a script of the transaction evaluates to an error. */
  const SCRIPT_SAID_NO = { code: "EVALUATION_FAILED" };

  const sameDatum = (utxo: { output: { plutusData?: string } }) =>
    ({ type: "inline", data: { type: "CBOR", content: utxo.output.plutusData! } }) as const;

  beforeAll(async () => {
    world = await deploy();
    writer = await world.actor();
    holder = await world.actor();
    await send(await mintDemoTokens(holder.protocol, 100n * ADA_UNIT));
    const write = await writer.vaults.write({
      underlying: ADA,
      strike: demoAsset(writer.protocol.scripts),
      underlyingPerOption: ADA_UNIT,
      strikePerOption: ADA_UNIT / 2n,
      expiry: world.chain.now + HOUR,
      amount: 20n,
    });
    await send(write.built);
    series = write.series;
    option = writer.vaults.optionAsset(series);
    await send(
      await writer.market.sell({ offered: option, amount: 20n, ask: ADA, unitPrice: 5n * ADA_UNIT }),
    );
    await send(await holder.market.buy((await holder.market.list(option))[0]!, 10n));
    vault = (await holder.vaults.find(series))!;
  }, 120_000);

  const exercise = (value: Vault["value"]) =>
    holder.protocol.builder.build(
      [
        spend.plutus({
          utxo: vault.utxo,
          script: holder.protocol.scripts.option,
          redeemer: { data: vaultAction.exercise() },
        }),
        mint.plutus({
          script: holder.protocol.scripts.option,
          redeemer: { data: optionMint.burn() },
          assets: { [optionName(series)]: -10n },
        }),
        output({ address: vault.utxo.output.address, value, datum: sameDatum(vault.utxo) }),
        validity({ until: world.chain.now + 60_000 }),
      ],
      { payer: holder.wallet },
    );

  it("runs the scripts: an honest exercise costs execution units", async () => {
    const built = await holder.vaults.exercise(vault, 10n);
    expect(built.exUnits.steps).toBeGreaterThan(0n);
    expect(built.redeemers).toHaveLength(2);
  }, 120_000);

  it("rejects an exercise that takes the underlying without paying the strike", async () => {
    await expect(exercise(adjust(vault.value, ADA, -10n * ADA_UNIT))).rejects.toMatchObject(SCRIPT_SAID_NO);
  }, 120_000);

  it("rejects an exercise that takes more underlying than the options burned", async () => {
    const paid = adjust(vault.value, vault.terms.strike, 5n * ADA_UNIT);
    await expect(exercise(adjust(paid, ADA, -11n * ADA_UNIT))).rejects.toMatchObject(SCRIPT_SAID_NO);
    // The same transaction taking exactly 10 ADA is fine.
    await expect(exercise(adjust(paid, ADA, -10n * ADA_UNIT))).resolves.toBeDefined();
  }, 120_000);

  it("rejects minting options without locking a vault", async () => {
    const { utxos } = await holder.protocol.payer();
    const seed = utxos[0]!;
    const fake = seriesOf(seed);
    await expect(
      holder.protocol.builder.build(
        [
          spend.pubKey({ utxo: seed }),
          referenceInput({ utxo: await holder.protocol.settingsUtxo() }),
          mint.plutus({
            script: holder.protocol.scripts.option,
            redeemer: { data: optionMint.write(seed) },
            assets: { [optionName(fake)]: 1_000n, [vaultName(fake)]: 1n },
          }),
        ],
        { payer: holder.wallet },
      ),
    ).rejects.toMatchObject(SCRIPT_SAID_NO);
  }, 120_000);

  it("rejects minting more options of an existing series", async () => {
    await expect(
      holder.protocol.builder.build(
        mint.plutus({
          script: holder.protocol.scripts.option,
          redeemer: { data: optionMint.burn() },
          assets: { [optionName(series)]: 5n },
        }),
        { payer: holder.wallet },
      ),
    ).rejects.toMatchObject(SCRIPT_SAID_NO);
  }, 120_000);

  /** A fill of the whole order built by hand, the seller's output holding `sellerGets`. */
  const fillAll = async (sellerGets: bigint) => {
    const [order] = await holder.market.list(option);
    const tag = outRefData(order!.ref);
    return holder.protocol.builder.build(
      [
        spend.plutus({
          utxo: order!.utxo,
          script: holder.protocol.scripts.market,
          redeemer: { data: orderAction.buy() },
        }),
        referenceInput({ utxo: await holder.protocol.settingsUtxo() }),
        output({
          address: order!.terms.seller,
          value: { lovelace: sellerGets },
          datum: { type: "inline", data: tag },
        }),
        // More than the 1% fee, and enough for an output to exist.
        output({
          address: world.treasury,
          value: { lovelace: 2n * ADA_UNIT },
          datum: { type: "inline", data: tag },
        }),
      ],
      { payer: holder.wallet },
    );
  };
  /** 10 options at 5 ADA each. */
  const cost = 50n * ADA_UNIT;
  const orderAda = async () => (await holder.market.list(option))[0]!.value.lovelace!;

  it("rejects a fill that underpays the seller or keeps the order's ada", async () => {
    await expect(fillAll(cost - 1n)).rejects.toMatchObject(SCRIPT_SAID_NO);
    // Paid in full, but the order closes and its ada is not handed back.
    await expect(fillAll(cost)).rejects.toMatchObject(SCRIPT_SAID_NO);
    await expect(fillAll(cost + (await orderAda()))).resolves.toBeDefined();
  }, 120_000);

  it("rejects a fill once the protocol is paused", async () => {
    const honest = cost + (await orderAda());
    await expect(fillAll(honest)).resolves.toBeDefined();
    await world.govern({ paused: true });
    // The very same transaction, now reading the paused Settings.
    await expect(fillAll(honest)).rejects.toMatchObject(SCRIPT_SAID_NO);
  }, 120_000);
});
