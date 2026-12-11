//// Fixtures shared by the validator tests.

use aiken/interval
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets.{Assets, add, from_lovelace}
use cardano/transaction.{
  Datum, InlineDatum, Input, NoDatum, Output, OutputReference, Transaction,
  ValidityRange,
}
use contracts_library/settings/types.{SettingsDatum} as settings_types
use moonrocks/types.{Asset}
use protocol_settings.{ProtocolParams, ProtocolSettings}

pub const settings_policy =
  #"11111111111111111111111111111111111111111111111111111111"

pub const settings_token_name = "settings"

/// Hash of the option script in tests (its policy id and payment credential).
pub const option_policy =
  #"22222222222222222222222222222222222222222222222222222222"

/// Hash of the market script in tests.
pub const market_hash =
  #"33333333333333333333333333333333333333333333333333333333"

pub const usd_policy =
  #"44444444444444444444444444444444444444444444444444444444"

pub const junk_policy =
  #"55555555555555555555555555555555555555555555555555555555"

pub const writer_key =
  #"aa000000000000000000000000000000000000000000000000000000"

pub const holder_key =
  #"bb000000000000000000000000000000000000000000000000000000"

pub const treasury_key =
  #"cc000000000000000000000000000000000000000000000000000000"

pub const stake_key =
  #"dd000000000000000000000000000000000000000000000000000000"

pub const ada = Asset { policy: "", name: "" }

pub const usd = Asset { policy: usd_policy, name: "tUSD" }

pub fn key_address(key: ByteArray) -> Address {
  address.from_verification_key(key)
}

pub const treasury =
  Address {
    payment_credential: VerificationKey(treasury_key),
    stake_credential: None,
  }

/// A script address delegated to `stake_key`, as a writer's vault would be.
pub fn script_address(hash: ByteArray) -> Address {
  Address {
    payment_credential: Script(hash),
    stake_credential: Some(Inline(VerificationKey(stake_key))),
  }
}

pub fn out_ref(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: index,
  }
}

pub fn output(address: Address, value: Assets, datum: Datum) -> Output {
  Output { address, value, datum, reference_script: None }
}

pub fn input(reference: OutputReference, out: Output) -> Input {
  Input { output_reference: reference, output: out }
}

/// A plain wallet input holding some ada.
pub fn wallet_input(reference: OutputReference) -> Input {
  input(
    reference,
    output(key_address(holder_key), from_lovelace(50_000_000), NoDatum),
  )
}

pub fn params(paused: Bool) -> ProtocolParams {
  ProtocolParams { paused, write_fee_bps: 30, trade_fee_bps: 100, treasury }
}

/// The Settings UTxO as a reference input: the settings NFT plus ada, with
/// `params` as the current value.
pub fn settings_input(current_params: ProtocolParams) -> Input {
  let current: Data = ProtocolSettings { params: current_params }
  input(
    out_ref(99),
    output(
      address.from_script(settings_policy),
      from_lovelace(2_000_000) |> add(settings_policy, settings_token_name, 1),
      InlineDatum(SettingsDatum { current, next: None, next_apply: None }),
    ),
  )
}

/// A transaction carrying the Settings UTxO as a reference input.
pub fn with_settings(
  tx: Transaction,
  current_params: ProtocolParams,
) -> Transaction {
  Transaction { ..tx, reference_inputs: [settings_input(current_params)] }
}

/// A validity range as the ledger hands it to a script: closed below, open
/// above.
pub fn valid_between(from: Int, until: Int) -> ValidityRange {
  interval.between(from, until - 1)
}
