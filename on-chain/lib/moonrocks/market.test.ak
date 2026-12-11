use aiken/fuzz
use cardano/address.{Script}
use cardano/assets.{add, from_lovelace}
use cardano/transaction.{InlineDatum, Output, Transaction}
use helpers.{
  holder_key, junk_policy, key_address, option_policy, out_ref, output, params,
  treasury_key, usd, usd_policy, writer_key,
}
use moonrocks/market.{validate_buy, validate_cancel}
use moonrocks/testing.{
  buy_tx, order_datum, order_input, order_output, order_ref, payment, series,
  unit_price,
}
use moonrocks/types.{OrderDatum}
use moonrocks/vault.{option_name}
use protocol_settings.{ProtocolParams}

/// Options in the order under test.
const listed = 100

fn order() -> Output {
  order_output(order_datum(), listed)
}

fn buy(tx: Transaction) -> Bool {
  validate_buy(order_datum(), order_ref, order(), params(False), tx)
}

/// Ada locked with the order under test (see `order_output`).
const deposit = 2_000_000

/// Outputs of a fill of `bought` options: what is left of the order, the
/// seller's payment and the 1% fee. A fill that closes the order hands its
/// ada back to the seller.
fn fill(bought: Int) -> List<Output> {
  let cost = bought * unit_price
  let fee = payment(treasury_key, cost / 100, order_ref)
  if bought == listed {
    [payment(writer_key, cost + deposit, order_ref), fee]
  } else {
    [
      order_output(order_datum(), listed - bought),
      payment(writer_key, cost, order_ref),
      fee,
    ]
  }
}

// ------------------------------------ BUY ------------------------------------

test buy_everything() {
  buy(buy_tx([order_input(order_ref, listed)], fill(listed)))
}

test buy_part() {
  buy(buy_tx([order_input(order_ref, listed)], fill(40)))
}

test buy_any_amount(bought via fuzz.int_between(1, listed)) {
  buy(buy_tx([order_input(order_ref, listed)], fill(bought)))
}

test buy_everything_fails_keeping_the_deposit() fail {
  // Paid in full, but the ada the seller locked with the order is not handed
  // back.
  let outputs = [
    payment(writer_key, listed * unit_price, order_ref),
    payment(treasury_key, listed * unit_price / 100, order_ref),
  ]
  buy(buy_tx([order_input(order_ref, listed)], outputs))
}

test buy_never_underpays(bought via fuzz.int_between(1, listed)) fail {
  let outputs = [
    order_output(order_datum(), listed - bought),
    payment(writer_key, bought * unit_price - 1, order_ref),
    payment(treasury_key, bought * unit_price / 100, order_ref),
  ]
  buy(buy_tx([order_input(order_ref, listed)], outputs))
}

test buy_with_no_fee_configured() {
  let free = ProtocolParams { ..params(False), trade_fee_bps: 0 }
  let outputs = [
    order_output(order_datum(), 60),
    payment(writer_key, 40 * unit_price, order_ref),
  ]
  validate_buy(
    order_datum(),
    order_ref,
    order(),
    free,
    buy_tx([order_input(order_ref, listed)], outputs),
  )
}

test buy_priced_in_a_token() {
  // The premium is asked in tUSD: payment and fee are in tUSD.
  let datum = OrderDatum { ..order_datum(), ask: usd, unit_price: 20_000 }
  let own = order_output(datum, listed)
  let tag: Data = order_ref
  let pay = fn(to: ByteArray, amount: Int) {
    output(
      key_address(to),
      from_lovelace(1_200_000) |> add(usd_policy, usd.name, amount),
      InlineDatum(tag),
    )
  }
  let outputs = [
    order_output(datum, 60),
    pay(writer_key, 800_000),
    pay(treasury_key, 8_000),
  ]
  validate_buy(
    datum,
    order_ref,
    own,
    params(False),
    buy_tx([helpers.input(order_ref, own)], outputs),
  )
}

/// A fill of the whole order priced in tUSD, the seller's payment holding
/// `lovelace`.
fn buy_everything_in_a_token(lovelace: Int) -> Bool {
  let datum = OrderDatum { ..order_datum(), ask: usd, unit_price: 20_000 }
  let own = order_output(datum, listed)
  let tag: Data = order_ref
  let pay = fn(to: ByteArray, held: Int, amount: Int) {
    output(
      key_address(to),
      from_lovelace(held) |> add(usd_policy, usd.name, amount),
      InlineDatum(tag),
    )
  }
  let outputs = [
    pay(writer_key, lovelace, 2_000_000),
    pay(treasury_key, 1_200_000, 20_000),
  ]
  validate_buy(
    datum,
    order_ref,
    own,
    params(False),
    buy_tx([helpers.input(order_ref, own)], outputs),
  )
}

test buy_everything_priced_in_a_token() {
  buy_everything_in_a_token(deposit)
}

test buy_everything_priced_in_a_token_fails_keeping_the_deposit() fail {
  buy_everything_in_a_token(deposit - 1)
}

test buy_fails_when_paused() fail {
  validate_buy(
    order_datum(),
    order_ref,
    order(),
    params(True),
    buy_tx([order_input(order_ref, listed)], fill(40)),
  )
}

test buy_fails_without_the_fee() fail {
  let outputs = [
    order_output(order_datum(), 60),
    payment(writer_key, 40 * unit_price, order_ref),
  ]
  buy(buy_tx([order_input(order_ref, listed)], outputs))
}

test buy_fails_paying_someone_else() fail {
  let outputs = [
    order_output(order_datum(), 60),
    payment(holder_key, 40 * unit_price, order_ref),
    payment(treasury_key, 40 * unit_price / 100, order_ref),
  ]
  buy(buy_tx([order_input(order_ref, listed)], outputs))
}

test buy_fails_with_an_untagged_payment() fail {
  // Paid in full, but tagged with another order: it could be paying for that
  // one instead.
  let outputs = [
    order_output(order_datum(), 60),
    payment(writer_key, 40 * unit_price, out_ref(6)),
    payment(treasury_key, 40 * unit_price / 100, order_ref),
  ]
  buy(buy_tx([order_input(order_ref, listed)], outputs))
}

test buy_fails_taking_nothing() fail {
  let outputs = [order_output(order_datum(), listed)]
  buy(buy_tx([order_input(order_ref, listed)], outputs))
}

test buy_fails_filling_two_identical_orders_at_once() fail {
  // Two orders with the same datum, one continuation: each would claim it.
  let outputs = [
    order_output(order_datum(), 60),
    payment(writer_key, 40 * unit_price, order_ref),
    payment(treasury_key, 40 * unit_price / 100, order_ref),
  ]
  buy(
    buy_tx(
      [order_input(order_ref, listed), order_input(out_ref(6), listed)],
      outputs,
    ),
  )
}

test buy_fails_with_two_continuations() fail {
  let outputs = [
    order_output(order_datum(), 30),
    order_output(order_datum(), 30),
    ..fill(40)
  ]
  buy(buy_tx([order_input(order_ref, listed)], outputs))
}

test buy_fails_repricing_the_rest() fail {
  // The buyer leaves the rest under a datum of its own: that is no
  // continuation, so the whole order counts as bought.
  let repriced = OrderDatum { ..order_datum(), unit_price: 1 }
  let outputs = [
    order_output(repriced, 60),
    payment(writer_key, 40 * unit_price, order_ref),
    payment(treasury_key, 40 * unit_price / 100, order_ref),
  ]
  buy(buy_tx([order_input(order_ref, listed)], outputs))
}

test buy_fails_draining_ada_from_the_rest() fail {
  let rest = output(
    order().address,
    from_lovelace(1_000_000)
      |> add(option_policy, option_name(series()), 60),
    order().datum,
  )
  let outputs = [
    rest,
    payment(writer_key, 40 * unit_price, order_ref),
    payment(treasury_key, 40 * unit_price / 100, order_ref),
  ]
  buy(buy_tx([order_input(order_ref, listed)], outputs))
}

test buy_fails_adding_a_junk_token_to_the_rest() fail {
  let rest = Output {
    ..order_output(order_datum(), 60),
    value: order_output(order_datum(), 60).value |> add(junk_policy, "junk", 1),
  }
  let outputs = [
    rest,
    payment(writer_key, 40 * unit_price, order_ref),
    payment(treasury_key, 40 * unit_price / 100, order_ref),
  ]
  buy(buy_tx([order_input(order_ref, listed)], outputs))
}

test buy_fails_with_a_free_price() fail {
  let datum = OrderDatum { ..order_datum(), unit_price: 0 }
  let own = order_output(datum, listed)
  validate_buy(
    datum,
    order_ref,
    own,
    params(False),
    buy_tx([helpers.input(order_ref, own)], []),
  )
}

test buy_from_the_treasury_needs_one_output_for_both() fail {
  // The seller is the treasury: paying the cost once must not also count as
  // the fee.
  let datum = OrderDatum { ..order_datum(), seller: helpers.treasury }
  let own = order_output(datum, listed)
  let outputs = [
    order_output(datum, 60),
    payment(treasury_key, 40 * unit_price, order_ref),
  ]
  validate_buy(
    datum,
    order_ref,
    own,
    params(False),
    buy_tx([helpers.input(order_ref, own)], outputs),
  )
}

test buy_everything_from_the_treasury() {
  // One output: the cost, the fee and the order's ada.
  let datum = OrderDatum { ..order_datum(), seller: helpers.treasury }
  let own = order_output(datum, listed)
  let cost = listed * unit_price
  validate_buy(
    datum,
    order_ref,
    own,
    params(False),
    buy_tx(
      [helpers.input(order_ref, own)],
      [payment(treasury_key, cost + cost / 100 + deposit, order_ref)],
    ),
  )
}

// ----------------------------------- CANCEL ----------------------------------

test cancel_by_the_seller() {
  validate_cancel(
    order_datum(),
    Transaction { ..transaction.placeholder, extra_signatories: [writer_key] },
  )
}

test cancel_fails_for_anyone_else() fail {
  validate_cancel(
    order_datum(),
    Transaction { ..transaction.placeholder, extra_signatories: [holder_key] },
  )
}

test cancel_by_a_script_seller() {
  let dao = Script(junk_policy)
  let datum = OrderDatum {
    ..order_datum(),
    seller: address.from_script(junk_policy),
  }
  validate_cancel(
    datum,
    Transaction { ..transaction.placeholder, withdrawals: [Pair(dao, 0)] },
  )
}
