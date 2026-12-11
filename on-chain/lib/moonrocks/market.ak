//// Sell orders: validation logic.
//// See `spec/market.md`. `validators/market.ak` is a thin wrapper over the
//// functions in this module.
////
//// An order is one UTxO at the market script holding tokens for sale at a
//// fixed unit price. Anyone can take part or all of it by paying the seller;
//// the seller can withdraw it at any time.

use aiken/collection/list
use cardano/assets
use cardano/transaction.{Output, OutputReference, Transaction}
use contracts_library/authorization
use moonrocks/types.{OrderDatum}
use moonrocks/utils.{paid, paid_with, quantity}
use protocol_settings.{ProtocolParams}

/// What is left of an order holds only ada and the offered asset, and no
/// reference script.
pub fn is_clean(output: Output, datum: OrderDatum) -> Bool {
  output.reference_script == None && list.all(
    assets.flatten(output.value),
    fn(entry) {
      let (policy, name, _) = entry
      policy == assets.ada_policy_id || policy == datum.offered.policy && name == datum.offered.name
    },
  )
}

/// Full validation of `Buy`. `own_input` is the order being spent, `own_ref`
/// its output reference and `datum` its decoded datum.
///
/// The amount bought is whatever the order loses: all of it when no output
/// continues the order, else the difference with the one that does. The seller
/// is paid `bought * unit_price` and the treasury its fee on top, both in
/// outputs tagged with `own_ref`.
///
/// The ada the seller locked with the order is the seller's: a fill that
/// closes the order hands it back in the payment, and one that leaves a rest
/// keeps it there.
///
/// > [!WARNING]
/// > Fails the transaction when another input shares this order's address and
/// > datum: identical orders are filled one transaction at a time, so one
/// > continuation can never stand for two of them.
pub fn validate_buy(
  datum: OrderDatum,
  own_ref: OutputReference,
  own_input: Output,
  params: ProtocolParams,
  tx: Transaction,
) -> Bool {
  let Transaction { inputs, outputs, .. } = tx

  // Trading stops while the protocol is paused.
  expect !params.paused
  expect datum.unit_price > 0

  let same_order = fn(output: Output) {
    output.address == own_input.address && output.datum == own_input.datum
  }
  expect list.count(inputs, fn(input) { same_order(input.output) }) == 1

  let available = quantity(own_input.value, datum.offered)
  let deposit = assets.lovelace_of(own_input.value)
  // What is left of the order, and the ada released by closing it.
  let (remaining, released) = when list.filter(outputs, same_order) is {
    [] -> (0, deposit)
    [rest] -> {
      expect is_clean(rest, datum)
      expect assets.lovelace_of(rest.value) >= deposit
      (quantity(rest.value, datum.offered), 0)
    }
    _ -> fail @"more than one continuation"
  }
  let bought = available - remaining
  expect bought > 0

  let cost = bought * datum.unit_price
  let fee = protocol_settings.fee(cost, params.trade_fee_bps)
  let tag: Data = own_ref
  if datum.seller == params.treasury {
    // One address plays both roles: a single output must hold both amounts.
    paid_with(outputs, datum.seller, datum.ask, cost + fee, released, tag)
  } else {
    and {
      paid_with(outputs, datum.seller, datum.ask, cost, released, tag),
      fee == 0 || paid(outputs, params.treasury, datum.ask, fee, tag),
    }
  }
}

/// Full validation of `Cancel`: the seller's payment credential approves. A key
/// approves by signing, a script by being invoked (withdraw-0).
pub fn validate_cancel(datum: OrderDatum, tx: Transaction) -> Bool {
  authorization.is_authorized(
    datum.seller.payment_credential,
    tx.extra_signatories,
    tx.withdrawals,
  )
}
