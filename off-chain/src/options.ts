import {
  type BuiltTx,
  mint,
  output,
  type OutputPart,
  referenceInput,
  spend,
  type UTxO,
  validity,
} from "@meshsdk/core";
import { authorizationParts, type ScriptAuthorizer } from "@contracts-library/meshjs";

import { adjust, type AssetId, isAda, quantityOf, sameAsset, unitOf, type Value, valueOf } from "./assets.js";
import {
  type Credential,
  decodeOptionDatum,
  optionDatum,
  optionMint,
  optionName,
  type OptionTerms,
  seriesOf,
  VAULT_PREFIX,
  vaultAction,
  vaultName,
} from "./datum.js";
import { type Protocol, TX_TTL_MS } from "./protocol.js";
import { paymentKeyHash, vaultAddress } from "./scripts.js";
import { feeOn } from "./settings.js";

// Option vaults: the transactions that write a series, exercise it, retire
// unsold options and reclaim the vault after expiry, and the reads that find
// vaults on chain. Mirrors ../../on-chain/lib/moonrocks/vault.ak; see
// ../../spec/options.md. No Node-only dependencies.

/**
 * Lovelace every vault holds on top of its collateral. Mirrors `min_deposit`
 * on chain.
 */
export const MIN_DEPOSIT = 2_000_000n;

/** More lovelace than exists: sizes a vault's value at its largest. */
const MAX_LOVELACE = 45_000_000_000_000_000n;

/** The largest quantity of a token an output can hold: sizes it at its largest. */
const MAX_TOKENS = 9_223_372_036_854_775_807n;

/** A vault as it sits on chain. */
export type Vault = {
  /** The UTxO holding the vault NFT. */
  utxo: UTxO;
  /** The terms of the series, from its datum. */
  terms: OptionTerms;
  /** Everything the vault holds, by unit. */
  value: Value;
  /** Units of the underlying asset held (the ada deposit included when it is ada). */
  underlying: bigint;
  /** Units of the strike asset paid in so far (the ada deposit included when it is ada). */
  strike: bigint;
};

/** A vault with the number of its option tokens still in circulation. */
export type Series = Vault & {
  /** Option tokens minted and not burned yet. */
  outstanding: bigint;
  /** The lovelace the vault was opened with besides its collateral (see `depositOf`). */
  deposit: bigint;
  /** `underlying` without the deposit: what backs the outstanding options. */
  collateral: bigint;
  /** `strike` without the deposit: what exercises have paid in and the writer has not taken. */
  strikePaid: bigint;
};

/** What to write: the terms of a new series and how many options of it. */
export type WriteTerms = {
  /** Locked as collateral and delivered on exercise. */
  underlying: AssetId;
  /** Paid on exercise. */
  strike: AssetId;
  /** Units of `underlying` one option delivers. */
  underlyingPerOption: bigint;
  /** Units of `strike` one option costs to exercise. */
  strikePerOption: bigint;
  /** POSIX milliseconds: exercise before it, reclaim after it. */
  expiry: number;
  /** How many option tokens to mint. */
  amount: bigint;
  /**
   * Who may retire and reclaim. Defaults to the wallet's payment key; a script
   * credential (a multisig, a DAO, a smart wallet) approves by being invoked.
   */
  writer?: Credential;
};

/** How a script writer approves a retire or a reclaim (a withdraw-0). */
export type WriterApproval = { authorizer?: ScriptAuthorizer };

function positive(name: string, value: bigint): void {
  if (value <= 0n) throw new Error(`${name} must be positive`);
}

/** Read a UTxO at the option script as a vault. Throws when it is not one. */
export function readVault(utxo: UTxO, optionPolicyId: string): Vault {
  if (utxo.output.plutusData === undefined) throw new Error("The UTxO holds no inline datum");
  const terms = decodeOptionDatum(utxo.output.plutusData);
  const value = valueOf(utxo.output.amount);
  // Only the vault NFT proves the datum is the one the policy checked.
  if (value[optionPolicyId + vaultName(terms.series)] !== 1n) {
    throw new Error("The UTxO does not hold the vault NFT its datum names");
  }
  return {
    utxo,
    terms,
    value,
    underlying: quantityOf(value, terms.underlying),
    strike: quantityOf(value, terms.strike),
  };
}

export class OptionVaults {
  constructor(readonly protocol: Protocol) {}

  private get policy(): string {
    return this.protocol.scripts.optionPolicyId;
  }

  /** The option token of a series, as an asset. */
  optionAsset(series: string): AssetId {
    return { policyId: this.policy, assetName: optionName(series) };
  }

  // ----------------------------------- reads ---------------------------------

  /** The vault made by a write transaction, once it is on chain. */
  async fromTx(txHash: string): Promise<Vault | undefined> {
    for (const utxo of await this.protocol.provider.fetchUTxOs(txHash)) {
      try {
        return readVault(utxo, this.policy);
      } catch {
        // not the vault output
      }
    }
    return undefined;
  }

  /** The vault of a series, or undefined when it was reclaimed or never written. */
  async find(series: string): Promise<Vault | undefined> {
    const unit = this.policy + vaultName(series);
    const holders = await this.protocol.provider.fetchAssetAddresses(unit);
    for (const { address } of holders) {
      const utxos = await this.protocol.provider.fetchAddressUTxOs(address, unit);
      for (const utxo of utxos) {
        try {
          return readVault(utxo, this.policy);
        } catch {
          // keep looking
        }
      }
    }
    return undefined;
  }

  /**
   * Every open vault, with the option tokens of its series still in
   * circulation. One lookup per vault: fine for a demo, an indexer's job at
   * scale.
   */
  async list(): Promise<Series[]> {
    const supply = new Map<string, bigint>();
    let cursor: number | string | undefined;
    do {
      const page = await this.protocol.provider.fetchCollectionAssets(this.policy, cursor);
      for (const { unit, quantity } of page.assets) supply.set(unit, BigInt(quantity));
      cursor = page.assets.length > 0 ? (page.next ?? undefined) : undefined;
    } while (cursor !== undefined);

    const open = [...supply]
      .filter(([unit, quantity]) => quantity > 0n && unit.startsWith(this.policy + VAULT_PREFIX))
      .map(([unit]) => unit.slice(this.policy.length + VAULT_PREFIX.length));
    const vaults = await Promise.all(
      open.map(async (series) => {
        const vault = await this.find(series);
        if (vault === undefined) return undefined;
        const deposit = await this.depositOf(vault);
        const net = (held: bigint, asset: AssetId) => {
          const rest = isAda(asset) ? held - deposit : held;
          return rest > 0n ? rest : 0n;
        };
        return {
          ...vault,
          outstanding: supply.get(this.policy + optionName(vault.terms.series)) ?? 0n,
          deposit,
          collateral: net(vault.underlying, vault.terms.underlying),
          strikePaid: net(vault.strike, vault.terms.strike),
        };
      }),
    );
    return vaults
      .filter((vault): vault is Series => vault !== undefined)
      .sort((a, b) => a.terms.expiry - b.terms.expiry);
  }

  // ----------------------------------- write ---------------------------------

  /**
   * The lovelace a new vault holds besides its collateral: `MIN_DEPOSIT`, or
   * more when the vault at its largest (both assets held, in any quantity)
   * needs more, so nobody who exercises ever has to top it up. It follows
   * from the vault's address and terms alone, so it can be told apart from
   * ada collateral or ada strike later (see `depositOf`).
   */
  private async deposit(address: string, terms: OptionTerms): Promise<bigint> {
    const largest: Record<string, bigint> = {
      lovelace: MAX_LOVELACE,
      [this.policy + vaultName(terms.series)]: 1n,
    };
    if (!isAda(terms.underlying)) largest[unitOf(terms.underlying)] = MAX_TOKENS;
    if (!isAda(terms.strike)) largest[unitOf(terms.strike)] = MAX_TOKENS;
    const least = await this.protocol.minLovelace(
      output({
        address,
        value: largest,
        datum: { type: "inline", data: optionDatum(terms) },
      }),
    );
    return least > MIN_DEPOSIT ? least : MIN_DEPOSIT;
  }

  /**
   * The deposit a vault was opened with, worked out again from its address
   * and terms at today's protocol parameters. It is what `write` locks, so it
   * is exact for vaults this library wrote unless the ledger's min-UTxO price
   * changed since.
   */
  depositOf(vault: Vault): Promise<bigint> {
    return this.deposit(vault.utxo.output.address, vault.terms);
  }

  /**
   * Build the transaction that opens a vault: it spends a wallet UTxO as the
   * series' one-shot seed, locks the collateral of every option plus the
   * deposit, mints the vault NFT and the option tokens (to the wallet), and
   * pays the write fee to the treasury. The vault sits at the option script
   * with the wallet's stake credential, so ada collateral keeps earning the
   * writer's staking rewards. Fails while the protocol is paused.
   *
   * Returns the built, UNSIGNED transaction (`await built.sign()` then
   * `await built.submit()`), the series and its terms.
   */
  async write(
    write: WriteTerms,
  ): Promise<{ built: BuiltTx; series: string; terms: OptionTerms; fee: bigint }> {
    positive("amount", write.amount);
    positive("underlyingPerOption", write.underlyingPerOption);
    positive("strikePerOption", write.strikePerOption);
    if (sameAsset(write.underlying, write.strike)) {
      throw new Error("The underlying and the strike must be different assets");
    }
    for (const asset of [write.underlying, write.strike]) {
      if (asset.policyId === this.policy) {
        throw new Error("Options on option tokens or vault NFTs are not allowed");
      }
    }
    const now = await this.protocol.now();
    if (write.expiry <= now) throw new Error("The expiry is in the past");

    const [{ utxos, changeAddress }, settings] = await Promise.all([
      this.protocol.payer(),
      this.protocol.currentParams(),
    ]);
    if (settings.params.paused) throw new Error("The protocol is paused: no new vaults");
    const seed = utxos[0];
    if (seed === undefined) throw new Error("No UTxOs found in wallet");

    const series = seriesOf(seed);
    const writer: Credential = write.writer ?? {
      kind: "key",
      hash: paymentKeyHash(changeAddress),
    };
    const terms: OptionTerms = {
      writer,
      underlying: write.underlying,
      strike: write.strike,
      underlyingPerOption: write.underlyingPerOption,
      strikePerOption: write.strikePerOption,
      expiry: write.expiry,
      series,
    };

    const address = vaultAddress(this.protocol.scripts, changeAddress);
    const collateral = write.amount * write.underlyingPerOption;
    const deposit = await this.deposit(address, terms);
    const value = adjust(
      { lovelace: deposit, [this.policy + vaultName(series)]: 1n },
      write.underlying,
      collateral,
    );

    const fee = feeOn(collateral, settings.params.writeFeeBps);
    const feePayment: OutputPart | false =
      fee > 0n &&
      (await this.protocol.payment({
        address: settings.params.treasury,
        asset: write.underlying,
        amount: fee,
        tag: series,
        label: "fee",
      }));

    const built = await this.protocol.builder.build(
      [
        spend.pubKey({ utxo: seed, label: "seed" }),
        referenceInput({ utxo: settings.utxo, label: "settings" }),
        mint.plutus({
          script: this.protocol.scripts.option,
          redeemer: { data: optionMint.write(seed) },
          assets: { [optionName(series)]: write.amount, [vaultName(series)]: 1n },
        }),
        output({
          address,
          value,
          datum: { type: "inline", data: optionDatum(terms) },
          label: "vault",
        }),
        feePayment,
        // The vault must be written strictly before it expires.
        validity({ until: Math.min(write.expiry, now + TX_TTL_MS) }),
      ],
      { payer: this.protocol.wallet },
    );
    return { built, series, terms, fee };
  }

  // ---------------------------------- exercise -------------------------------

  /** The vault's continuing output: same address, same datum, a new value. */
  private continuation(vault: Vault, value: Value): OutputPart {
    return output({
      address: vault.utxo.output.address,
      value,
      // Byte for byte the datum the vault holds: the terms never change.
      datum: { type: "inline", data: { type: "CBOR", content: vault.utxo.output.plutusData! } },
      label: "vault",
    });
  }

  /**
   * Build the transaction that exercises `amount` options: it burns them from
   * the wallet, pays their strike into the vault and takes their underlying
   * out, to the wallet. Works whatever the Settings say; fails once the series
   * has expired. Returns the built, UNSIGNED transaction.
   */
  async exercise(vault: Vault, amount: bigint): Promise<BuiltTx> {
    positive("amount", amount);
    const { terms } = vault;
    const now = await this.protocol.now();
    if (now >= terms.expiry) throw new Error("The series has expired");

    let value = adjust(vault.value, terms.underlying, -(amount * terms.underlyingPerOption));
    value = adjust(value, terms.strike, amount * terms.strikePerOption);
    this.keepDeposit(vault, value);

    return this.protocol.builder.build(
      [
        spend.plutus({
          utxo: vault.utxo,
          script: this.protocol.scripts.option,
          redeemer: { data: vaultAction.exercise() },
          label: "vault",
        }),
        mint.plutus({
          script: this.protocol.scripts.option,
          redeemer: { data: optionMint.burn() },
          assets: { [optionName(terms.series)]: -amount },
        }),
        this.continuation(vault, value),
        validity({ until: Math.min(terms.expiry, now + TX_TTL_MS) }),
      ],
      { payer: this.protocol.wallet },
    );
  }

  /**
   * The collateral of a vault is the underlying it holds, less the deposit
   * when the underlying is ada. Taking more options' worth than that would
   * eat the deposit: refuse it here, with a clearer message than the script's.
   */
  private keepDeposit(vault: Vault, next: Value): void {
    if (isAda(vault.terms.underlying) && next.lovelace! < MIN_DEPOSIT) {
      throw new Error("The vault does not hold the collateral of that many options");
    }
  }

  // ----------------------------------- retire --------------------------------

  /**
   * Build the transaction by which the writer retires `amount` options it
   * still holds: it burns them and takes their collateral back, to the wallet.
   * With `takeStrike`, the strike already paid in by exercises comes out too.
   * The wallet must hold the writer's key, or `authorizer` must describe the
   * writer script's approval. Returns the built, UNSIGNED transaction.
   */
  async retire(
    vault: Vault,
    amount: bigint,
    options: WriterApproval & { takeStrike?: boolean } = {},
  ): Promise<BuiltTx> {
    positive("amount", amount);
    const { terms } = vault;
    let value = adjust(vault.value, terms.underlying, -(amount * terms.underlyingPerOption));
    this.keepDeposit(vault, value);
    if (options.takeStrike) {
      if (isAda(terms.strike)) {
        // Ada strike sits with the deposit: leave what the vault must hold.
        const least = await this.protocol.minLovelace(this.continuation(vault, value));
        const keep = least > MIN_DEPOSIT ? least : MIN_DEPOSIT;
        if (value.lovelace! > keep) value = { ...value, lovelace: keep };
      } else {
        value = adjust(value, terms.strike, -vault.strike);
      }
    }

    return this.protocol.builder.build(
      [
        authorizationParts(terms.writer, options.authorizer),
        spend.plutus({
          utxo: vault.utxo,
          script: this.protocol.scripts.option,
          redeemer: { data: vaultAction.retire() },
          label: "vault",
        }),
        mint.plutus({
          script: this.protocol.scripts.option,
          redeemer: { data: optionMint.burn() },
          assets: { [optionName(terms.series)]: -amount },
        }),
        this.continuation(vault, value),
      ],
      { payer: this.protocol.wallet },
    );
  }

  // ----------------------------------- reclaim -------------------------------

  /**
   * Build the transaction by which the writer closes an expired vault: it
   * takes everything the vault holds (unexercised collateral, strike paid in,
   * the deposit) to the wallet and burns the vault NFT. `burnOptions` also
   * burns that many expired option tokens the wallet still holds. Fails until
   * the chain is past the expiry. Returns the built, UNSIGNED transaction.
   */
  async reclaim(
    vault: Vault,
    options: WriterApproval & { burnOptions?: bigint } = {},
  ): Promise<BuiltTx> {
    const { terms } = vault;
    // The script wants the whole validity range strictly after the expiry.
    const from = terms.expiry + 1;
    const firstSlot = this.protocol.builder.slotAt(from, "up");
    if ((await this.protocol.now()) < this.protocol.builder.timeAt(firstSlot)) {
      throw new Error(
        `The series has not expired yet (${new Date(terms.expiry).toISOString()})`,
      );
    }
    const burned: Record<string, bigint> = { [vaultName(terms.series)]: -1n };
    if (options.burnOptions !== undefined && options.burnOptions > 0n) {
      burned[optionName(terms.series)] = -options.burnOptions;
    }

    return this.protocol.builder.build(
      [
        authorizationParts(terms.writer, options.authorizer),
        spend.plutus({
          utxo: vault.utxo,
          script: this.protocol.scripts.option,
          redeemer: { data: vaultAction.reclaim() },
          label: "vault",
        }),
        mint.plutus({
          script: this.protocol.scripts.option,
          redeemer: { data: optionMint.burn() },
          assets: burned,
        }),
        validity({ from }),
      ],
      { payer: this.protocol.wallet },
    );
  }

  /**
   * Build the transaction that burns `amount` option tokens of a series from
   * the wallet, for nothing in return: housekeeping for options that expired
   * unexercised. Returns the built, UNSIGNED transaction.
   */
  async burn(series: string, amount: bigint): Promise<BuiltTx> {
    positive("amount", amount);
    return this.protocol.builder.build(
      mint.plutus({
        script: this.protocol.scripts.option,
        redeemer: { data: optionMint.burn() },
        assets: { [optionName(series)]: -amount },
      }),
      { payer: this.protocol.wallet },
    );
  }
}
