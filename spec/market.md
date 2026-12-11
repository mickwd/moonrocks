# Premium market

## Overview

An option is worth a **premium**. The market is where it is paid: a **seller**
puts tokens up for sale at a fixed unit price, and anyone can take some or all
of them by paying the seller directly. There is no pool, no matching engine and
no custody beyond the order's own UTxO.

- An **order** is one UTxO at the market script holding the tokens for sale.
- A **fill** can be partial: what is left stays for sale under the same terms.
- The protocol's revenue is a **trade fee** on the premium, paid by the buyer on
  top of the price, to the treasury named in the Settings instance.
- The seller can **cancel** at any time, paused or not.

The market is not tied to option tokens: any native token can be offered. It is
used here to sell options for ada or for a stable asset.

Code: [`on-chain/validators/market.ak`](../on-chain/validators/market.ak), a
thin wrapper over [`on-chain/lib/moonrocks/market.ak`](../on-chain/lib/moonrocks/market.ak).
Transactions: [`off-chain/src/market.ts`](../off-chain/src/market.ts).

## Actors

| Actor      | Role                                                                    |
|------------|-------------------------------------------------------------------------|
| Seller     | Places an order. Is paid on every fill. Its payment credential cancels. |
| Buyer      | Fills an order, in part or in full, paying the seller and the fee.      |
| Governance | Owns the Settings instance: pause flag, trade fee, treasury.            |
| Treasury   | The address in the Settings that receives the trade fee.                |

## Validator `market`

Parameters, as for the option validator:
- `settings_policy: PolicyId`
- `settings_token_name: AssetName`

### Datum

```aiken
pub type OrderDatum {
  seller: Address,     // paid on every fill; its payment credential cancels
  offered: Asset,      // what is for sale
  ask: Asset,          // what it is priced in
  unit_price: Int,     // units of `ask` per unit of `offered`
}
```

Inline and immutable. The order's value is the `offered` tokens for sale plus
the lovelace every UTxO must hold (the order's **deposit**, the seller's).

### Spending: `OrderAction = Buy | Cancel`

**`Buy`** reads the Settings UTxO as a reference input. Let `own_ref` be the
order's output reference, and call "this order" any UTxO with the same address
and the same datum.

| # | Rule |
|---|------|
| 1 | The protocol is not paused. |
| 2 | `unit_price > 0`. |
| 3 | Exactly one **input** is "this order": identical orders are filled one transaction at a time. |
| 4 | At most one **output** is "this order": the continuation. It is clean (only ada and the offered asset, no reference script) and holds at least the order's lovelace. |
| 5 | `bought = offered_in - offered_in_continuation` (everything when there is no continuation) and `bought > 0`. |
| 6 | `cost = bought * unit_price`. An output at exactly the seller's address, carrying `own_ref` as its inline datum, holds at least `cost` of the ask asset. If the fill closes the order (no continuation), that same output also holds the order's lovelace on top: the deposit goes back to the seller. |
| 7 | `fee = cost * clamp(trade_fee_bps, 0, 300) / 10000`, rounded down. If it is not zero, an output at exactly the treasury address, carrying `own_ref` as its inline datum, holds at least `fee` of the ask asset. |
| 8 | If the seller *is* the treasury, rules 6 and 7 are one output holding `cost + fee`. |

**`Cancel`** requires the seller's payment credential to approve, through the
contracts-library `authorization.is_authorized`: a key signs, a script is
invoked (zero-ada withdrawal). It reads no Settings.

## Transactions

### Sell

| | |
|---|---|
| Inputs | The seller's tokens. |
| Outputs | The order at the market script: the tokens plus min-UTxO lovelace, inline `OrderDatum`. |

No script runs: placing an order is a plain payment. It works while the
protocol is paused; filling it does not.

### Buy

| | |
|---|---|
| Inputs | The order (`Buy`); the buyer's funds. |
| Reference inputs | The Settings UTxO. |
| Outputs | The continuation, if the fill is partial; the payment to the seller, tagged with the order's reference (plus the order's lovelace on a closing fill); the fee to the treasury, tagged the same; the tokens to the buyer. |

### Cancel

| | |
|---|---|
| Inputs | The order (`Cancel`). |
| Outputs | Everything in it, to the seller. |
| Signatures | The seller's key, or the seller script's withdrawal. |

## Invariants

1. **The seller is paid in full.** Whatever leaves an order is paid for at
   `unit_price`, to the seller's exact address (payment and stake credential).
2. **The deposit is the seller's.** A partial fill keeps it in the order; a
   closing fill returns it in the payment. A buyer can never pocket it.
3. **The terms never change.** The continuation has the same address and datum,
   so nobody can re-price or redirect what is left.
4. **No double satisfaction.** Payments are tagged with the order's own output
   reference, so one payment cannot settle two orders. Two orders with the same
   datum cannot be spent together, so one continuation cannot stand for both.
5. **The seller always gets out.** `Cancel` reads no Settings and needs nothing
   but the seller's approval.
6. **Fees are bounded.** The trade fee rate is clamped to `[0, 3%]` by the
   validator, whatever the Settings say.
7. **No bloat.** A continuation carries no foreign token and no reference
   script.

## Known limits

- **Rounding to the ledger minimum.** A payment or a fee in ada must sit in an
  output that satisfies min-UTxO (about 1 ADA). Small ones are rounded up by the
  transaction builder, which makes small fills of cheap orders expensive for the
  buyer. Batching several orders in one fill would amortize it; it is not built.
- **An order cannot offer ada.** The offered asset shares the order's lovelace
  with its deposit; the off-chain library refuses to place such an order.
- **One fill per order per block.** An order is one UTxO: two buyers racing for
  it collide, and one of them rebuilds. Sellers who expect demand can split
  their inventory over several orders at different prices.
- **A price, not an auction.** The market does not discover a fair premium; the
  seller names one. Because the option tokens are plain native assets, they can
  also be traded on any DEX.
