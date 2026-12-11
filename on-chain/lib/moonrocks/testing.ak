//// Scenario builders for the vault and market tests: one covered-call series
//// and one sell order for its option tokens, plus the transactions that act
//// on them. Tests start from a valid transaction and break one thing.

use aiken/interval
use cardano/address.{VerificationKey}
use cardano/assets.{Assets, add, from_asset, from_lovelace}
use cardano/transaction.{
  InlineDatum, Input, Output, OutputReference, Transaction, ValidityRange,
  placeholder,
}
use helpers.{
  ada, holder_key, input, key_address, market_hash, option_policy, out_ref,
  output, script_address, treasury, usd, usd_policy, valid_between, wallet_input,
  writer_key,
}
use moonrocks/types.{Asset, OptionDatum, OrderDatum}
use moonrocks/vault.{option_name, series_of, vault_name}

// --------------------------------- THE SERIES --------------------------------

/// The UTxO spent to open the vault.
pub const seed = out_ref(0)

/// Where the vault sits once written.
pub const vault_ref = out_ref(1)

pub const expiry = 1_000_000

/// Options written: each is the right to buy 1 ada for 0.5 tUSD.
pub const written = 100

pub const underlying_per_option = 1_000_000

pub const strike_per_option = 500_000

/// 30 bps of the 100 ada locked.
pub const write_fee = 300_000

pub fn series() -> ByteArray {
  series_of(seed)
}

pub fn call_datum() -> OptionDatum {
  OptionDatum {
    writer: VerificationKey(writer_key),
    underlying: ada,
    strike: usd,
    underlying_per_option,
    strike_per_option,
    expiry,
    series: series(),
  }
}

/// A put on the same pair: tUSD is locked, ada is paid on exercise.
pub fn put_datum() -> OptionDatum {
  OptionDatum {
    ..call_datum(),
    underlying: usd,
    strike: ada,
    underlying_per_option: strike_per_option,
    strike_per_option: underlying_per_option,
  }
}

/// The value of a vault holding `lovelace`, `usd_quantity` tUSD and its NFT.
pub fn vault_value(lovelace: Int, usd_quantity: Int) -> Assets {
  from_lovelace(lovelace)
    |> add(usd_policy, usd.name, usd_quantity)
    |> add(option_policy, vault_name(series()), 1)
}

pub fn vault_output(datum: OptionDatum, value: Assets) -> Output {
  output(script_address(option_policy), value, InlineDatum(datum))
}

/// The call vault as written: collateral for every option plus the deposit.
pub fn fresh_vault() -> Output {
  vault_output(call_datum(), vault_value(102_000_000, 0))
}

/// The put vault as written: 50 tUSD of collateral plus the deposit.
pub fn fresh_put_vault() -> Output {
  vault_output(put_datum(), vault_value(2_000_000, 50_000_000))
}

pub fn fee_output(lovelace: Int) -> Output {
  let tag: Data = series()
  output(treasury, from_lovelace(lovelace), InlineDatum(tag))
}

pub fn minted(options: Int) -> Assets {
  from_asset(option_policy, option_name(series()), options)
    |> add(option_policy, vault_name(series()), 1)
}

pub fn burned(options: Int) -> Assets {
  from_asset(option_policy, option_name(series()), 0 - options)
}

/// The transaction that writes a vault: spends the seed, mints, pays the fee.
pub fn write_tx(vault: Output, mint: Assets, fees: List<Output>) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [wallet_input(seed)],
    outputs: [vault, ..fees],
    mint,
    validity_range: valid_between(0, 500_000),
  }
}

/// A transaction spending `vault` into `next`, burning `options`.
pub fn spend_tx(
  vault: Output,
  next: List<Output>,
  mint: Assets,
  range: ValidityRange,
  signatories: List<ByteArray>,
) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [input(vault_ref, vault), wallet_input(out_ref(2))],
    outputs: next,
    mint,
    validity_range: range,
    extra_signatories: signatories,
  }
}

pub const before_expiry: ValidityRange = interval.between(100_000, 499_999)

pub const after_expiry: ValidityRange = interval.after(1_000_001)

// --------------------------------- THE ORDER ---------------------------------

pub const order_ref = out_ref(5)

/// Premium asked per option, in lovelace.
pub const unit_price = 30_000

pub fn option_asset() -> Asset {
  Asset { policy: option_policy, name: option_name(series()) }
}

pub fn order_datum() -> OrderDatum {
  OrderDatum {
    seller: key_address(writer_key),
    offered: option_asset(),
    ask: ada,
    unit_price,
  }
}

/// An order output holding `options` option tokens and 2 ada.
pub fn order_output(datum: OrderDatum, options: Int) -> Output {
  output(
    script_address(market_hash),
    from_lovelace(2_000_000)
      |> add(option_policy, option_name(series()), options),
    InlineDatum(datum),
  )
}

/// A payment tagged with the order being filled.
pub fn payment(
  to: ByteArray,
  lovelace: Int,
  reference: OutputReference,
) -> Output {
  let tag: Data = reference
  output(key_address(to), from_lovelace(lovelace), InlineDatum(tag))
}

pub fn order_input(reference: OutputReference, options: Int) -> Input {
  input(reference, order_output(order_datum(), options))
}

/// A transaction filling the orders in `orders` with the given outputs.
pub fn buy_tx(orders: List<Input>, outputs: List<Output>) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [wallet_input(out_ref(2)), ..orders],
    outputs,
    extra_signatories: [holder_key],
  }
}
