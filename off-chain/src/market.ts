import {
  type BuiltTx,
  deserializeAddress,
  output,
  referenceInput,
  spend,
  type UTxO,
} from "@meshsdk/core";
import { authorizationParts, type ScriptAuthorizer } from "@contracts-library/meshjs";

import { adjust, type AssetId, isAda, quantityOf, sameAsset, unitOf, type Value, valueOf } from "./assets.js";
import {
  type Credential,
  decodeOrderDatum,
  orderAction,
  orderDatum,
  type OrderTerms,
  outRefData,
  type OutRef,
} from "./datum.js";
import type { Protocol } from "./protocol.js";
import { feeOn } from "./settings.js";

// The premium market: the transactions that place a sell order, fill it in
// part or in full, and cancel it, and the read that lists the orders on chain.
// Mirrors ../../on-chain/lib/moonrocks/market.ak; see ../../spec/market.md.
// No Node-only dependencies.

/** A sell order as it sits on chain. */
export type Order = {
  /** The UTxO at the market script. */
  utxo: UTxO;
  /** Its output reference: what payments for it are tagged with. */
  ref: OutRef;
  /** The order's terms, from its datum. */
  terms: OrderTerms;
  /** Everything the order holds, by unit. */
  value: Value;
  /** Units of the offered asset still for sale. */
  available: bigint;
};

/** What a fill costs the buyer, in the ask asset. */
export type Quote = {
  /** Paid to the seller. */
  cost: bigint;
  /** Paid to the treasury on top. */
  fee: bigint;
};

/** Read a UTxO at the market script as an order. Throws when it is not one. */
export function readOrder(utxo: UTxO, networkId: number): Order {
  if (utxo.output.plutusData === undefined) throw new Error("The UTxO holds no inline datum");
  const terms = decodeOrderDatum(utxo.output.plutusData, networkId);
  const value = valueOf(utxo.output.amount);
  const available = quantityOf(value, terms.offered);
  // Anyone can leave anything at the market address: keep only what a buyer
  // could actually fill.
  if (isAda(terms.offered)) throw new Error("An order cannot offer ada");
  if (terms.unitPrice <= 0n) throw new Error("The order has no price");
  if (available <= 0n) throw new Error("The order holds nothing to sell");
  return {
    utxo,
    ref: { txHash: utxo.input.txHash, outputIndex: utxo.input.outputIndex },
    terms,
    value,
    available,
  };
}

/** The payment credential of an address. */
function paymentCredential(address: string): Credential {
  const { pubKeyHash, scriptHash } = deserializeAddress(address);
  if (scriptHash) return { kind: "script", hash: scriptHash };
  if (pubKeyHash) return { kind: "key", hash: pubKeyHash };
  throw new Error(`Cannot read the payment credential of ${address}`);
}

export class Market {
  constructor(readonly protocol: Protocol) {}

  // ----------------------------------- reads ---------------------------------

  /**
   * The open orders, cheapest first. `offered` keeps only the orders selling
   * that asset. UTxOs at the market address that are not fillable orders are
   * left out.
   */
  async list(offered?: AssetId): Promise<Order[]> {
    const utxos = await this.protocol.provider.fetchAddressUTxOs(
      this.protocol.scripts.marketAddress,
      offered && unitOf(offered),
    );
    const orders: Order[] = [];
    for (const utxo of utxos) {
      try {
        const order = readOrder(utxo, this.protocol.networkId);
        if (offered === undefined || sameAsset(order.terms.offered, offered)) orders.push(order);
      } catch {
        // not an order
      }
    }
    return orders.sort((a, b) =>
      a.terms.unitPrice < b.terms.unitPrice ? -1 : a.terms.unitPrice > b.terms.unitPrice ? 1 : 0,
    );
  }

  /** The order made by a sell transaction (or left by a fill), once on chain. */
  async fromTx(txHash: string): Promise<Order | undefined> {
    for (const utxo of await this.protocol.provider.fetchUTxOs(txHash)) {
      if (utxo.output.address !== this.protocol.scripts.marketAddress) continue;
      try {
        return readOrder(utxo, this.protocol.networkId);
      } catch {
        // not an order
      }
    }
    return undefined;
  }

  /** What buying `amount` of an order costs at the current trade fee. */
  async quote(order: Order, amount: bigint): Promise<Quote> {
    const { params } = await this.protocol.currentParams();
    const cost = amount * order.terms.unitPrice;
    return { cost, fee: feeOn(cost, params.tradeFeeBps) };
  }

  // ------------------------------------ sell ---------------------------------

  /**
   * Build the transaction that puts `amount` of `offered` up for sale at
   * `unitPrice` units of `ask` each. The wallet's address is paid on every
   * fill, and its payment key may cancel. The order also locks the little ada
   * every output must hold; it comes back when the order closes. Placing an
   * order works while the protocol is paused; filling it does not.
   * Returns the built, UNSIGNED transaction.
   */
  async sell(sell: {
    offered: AssetId;
    amount: bigint;
    ask: AssetId;
    unitPrice: bigint;
  }): Promise<BuiltTx> {
    if (sell.amount <= 0n) throw new Error("amount must be positive");
    if (sell.unitPrice <= 0n) throw new Error("unitPrice must be positive");
    if (isAda(sell.offered)) throw new Error("An order cannot offer ada");
    if (sameAsset(sell.offered, sell.ask)) {
      throw new Error("The offered and the asked asset must be different");
    }
    const { changeAddress } = await this.protocol.payer();
    const terms: OrderTerms = {
      seller: changeAddress,
      offered: sell.offered,
      ask: sell.ask,
      unitPrice: sell.unitPrice,
    };
    return this.protocol.builder.build(
      output({
        address: this.protocol.scripts.marketAddress,
        // No lovelace given: the order holds the minimum it needs.
        value: { [unitOf(sell.offered)]: sell.amount },
        datum: { type: "inline", data: orderDatum(terms) },
        label: "order",
      }),
      { payer: this.protocol.wallet },
    );
  }

  // ------------------------------------ buy ----------------------------------

  /**
   * Build the transaction that buys `amount` of an order: the tokens go to the
   * wallet, the seller is paid `amount * unitPrice`, and the treasury its fee
   * on top, both tagged with the order so no other input can claim them. A
   * partial fill leaves the rest for sale under the same terms; a fill that
   * closes the order hands the ada locked with it back to the seller. Fails
   * while the protocol is paused. Returns the built, UNSIGNED transaction.
   */
  async buy(order: Order, amount: bigint): Promise<BuiltTx> {
    if (amount <= 0n) throw new Error("amount must be positive");
    if (amount > order.available) {
      throw new Error(`The order only has ${order.available} left`);
    }
    const { utxo: settingsUtxo, params } = await this.protocol.currentParams();
    if (params.paused) throw new Error("The protocol is paused: no trading");

    const { terms } = order;
    const cost = amount * terms.unitPrice;
    const fee = feeOn(cost, params.tradeFeeBps);
    const tag = outRefData(order.ref);
    const closes = amount === order.available;
    // Ada released by closing the order: it is the seller's.
    const released = closes ? order.value.lovelace! : 0n;

    const rest =
      !closes &&
      output({
        address: order.utxo.output.address,
        value: adjust(order.value, terms.offered, -amount),
        // Byte for byte the datum the order holds: the terms never change.
        datum: { type: "inline", data: { type: "CBOR", content: order.utxo.output.plutusData! } },
        label: "order",
      });

    // One address playing both roles is paid both amounts in one output.
    const sellerIsTreasury = terms.seller === params.treasury;
    const sellerPayment = await this.protocol.payment({
      address: terms.seller,
      asset: terms.ask,
      amount: sellerIsTreasury ? cost + fee : cost,
      lovelace: released,
      tag,
      label: "payment",
    });
    const feePayment =
      !sellerIsTreasury &&
      fee > 0n &&
      (await this.protocol.payment({
        address: params.treasury,
        asset: terms.ask,
        amount: fee,
        tag,
        label: "fee",
      }));

    return this.protocol.builder.build(
      [
        spend.plutus({
          utxo: order.utxo,
          script: this.protocol.scripts.market,
          redeemer: { data: orderAction.buy() },
          label: "order",
        }),
        referenceInput({ utxo: settingsUtxo, label: "settings" }),
        rest,
        sellerPayment,
        feePayment,
      ],
      { payer: this.protocol.wallet },
    );
  }

  // ----------------------------------- cancel --------------------------------

  /**
   * Build the transaction by which the seller withdraws an order: everything
   * it holds goes to the wallet. Works whatever the Settings say. The wallet
   * must hold the seller's payment key, or `authorizer` must describe the
   * seller script's approval. Returns the built, UNSIGNED transaction.
   */
  async cancel(order: Order, options: { authorizer?: ScriptAuthorizer } = {}): Promise<BuiltTx> {
    return this.protocol.builder.build(
      [
        authorizationParts(paymentCredential(order.terms.seller), options.authorizer),
        spend.plutus({
          utxo: order.utxo,
          script: this.protocol.scripts.market,
          redeemer: { data: orderAction.cancel() },
          label: "order",
        }),
      ],
      { payer: this.protocol.wallet },
    );
  }
}
