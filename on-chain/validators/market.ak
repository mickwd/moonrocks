//// The premium market: fixed-price sell orders with partial fills.
//// A thin wrapper over the logic in `moonrocks/market.ak`.

use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference, Transaction, find_input}
use helpers.{
  params, settings_policy, settings_token_name, treasury_key, with_settings,
  writer_key,
}
use moonrocks/market as orders
use moonrocks/testing.{
  buy_tx, order_datum, order_input, order_output, order_ref, payment, unit_price,
}
use moonrocks/types.{Buy, Cancel, OrderAction, OrderDatum}
use protocol_settings

/// Parameterized by the Settings instance that governs trading (pause flag,
/// trade fee, treasury). Cancelling never reads it.
validator market(settings_policy: PolicyId, settings_token_name: AssetName) {
  spend(
    datum: Option<OrderDatum>,
    redeemer: OrderAction,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(order) = datum
    when redeemer is {
      Buy -> {
        expect Some(own_input) = find_input(self.inputs, own_ref)
        let params = protocol_settings.read(
          self,
          settings_policy,
          settings_token_name,
        )
        orders.validate_buy(order, own_ref, own_input.output, params, self)
      }
      Cancel -> orders.validate_cancel(order, self)
    }
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------
// The rules themselves are tested in lib/moonrocks/market.test.ak. These check
// the wiring: buying reads the Settings instance, cancelling does not.

fn buy_40() -> Transaction {
  buy_tx(
    [order_input(order_ref, 100)],
    [
      order_output(order_datum(), 60),
      payment(writer_key, 40 * unit_price, order_ref),
      payment(treasury_key, 40 * unit_price / 100, order_ref),
    ],
  )
}

fn run(redeemer: OrderAction, tx: Transaction) -> Bool {
  market.spend(
    settings_policy,
    settings_token_name,
    Some(order_datum()),
    redeemer,
    order_ref,
    tx,
  )
}

test buy_reads_the_settings() {
  run(Buy, buy_40() |> with_settings(params(False)))
}

test buy_fails_when_the_settings_say_paused() fail {
  run(Buy, buy_40() |> with_settings(params(True)))
}

test buy_fails_without_the_settings_reference() fail {
  run(Buy, buy_40())
}

test cancel_needs_no_settings() {
  // Paused or not, with or without a Settings instance: the seller gets out.
  run(
    Cancel,
    Transaction { ..transaction.placeholder, extra_signatories: [writer_key] },
  )
}

test cancel_fails_for_a_stranger() fail {
  run(Cancel, buy_40() |> with_settings(params(False)))
}
