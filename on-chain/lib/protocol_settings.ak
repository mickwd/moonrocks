use aiken/math
use cardano/address.{Address}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{Transaction}
use contracts_library/settings/utils.{get_settings_datum}

// This module only *reads* the Settings UTxO. The Settings validator itself is
// not compiled here and is not in blueprint/plutus.json: it ships precompiled in
// the `@contracts-library/meshjs` npm package, which the off-chain component
// uses to deploy and update it (from the project root):
//
//   just -f off-chain/Justfile settings-init   # launch it
//   just -f off-chain/Justfile settings-set    # propose + apply new parameters
//
// The validators are bound to that deployment's settings NFT through their
// parameters.

/// Hard ceiling on either protocol fee, in basis points (3%). Whatever the
/// Settings instance says, no validator charges more than this.
pub const max_fee_bps = 300

/// The parameters governance controls.
pub type ProtocolParams {
  /// While `True`, no new vault can be written and no order can be filled.
  /// Exercising, retiring, reclaiming and cancelling never read this flag.
  paused: Bool,
  /// Charged to the writer on the collateral locked, in the underlying asset.
  write_fee_bps: Int,
  /// Charged to the buyer on the premium paid, in the ask asset.
  trade_fee_bps: Int,
  /// Where the fees go.
  treasury: Address,
}

/// The protocol-wide settings stored in the contracts-library Settings UTxO
/// (its datum's `current` field). A single-field record encodes as
/// `Constr(0, [_])`, the shape the library's `settings_typed` validator
/// requires (the variant this project deploys).
pub type ProtocolSettings {
  params: ProtocolParams,
}

/// Read the parameters from the transaction's reference input that holds the
/// settings NFT. Fails if that reference input is missing or malformed.
/// `settings_policy` and `settings_token_name` must come from validator
/// parameters, never from a datum or redeemer.
pub fn read(
  tx: Transaction,
  settings_policy: PolicyId,
  settings_token_name: AssetName,
) -> ProtocolParams {
  let datum = get_settings_datum(tx, settings_policy, settings_token_name)
  expect settings: ProtocolSettings = datum.current
  settings.params
}

/// The fee on `amount` at `bps` basis points, rounded down. The rate is clamped
/// to `[0, max_fee_bps]`, so a bad Settings value can neither overcharge nor
/// make the fee negative.
pub fn fee(amount: Int, bps: Int) -> Int {
  amount * math.clamp(bps, min: 0, max: max_fee_bps) / 10_000
}

test fee_is_rounded_down() {
  fee(1_000_000, 30) == 3_000 && fee(999, 30) == 2 && fee(100, 30) == 0
}

test fee_rate_is_capped() {
  fee(1_000_000, 10_000) == fee(1_000_000, max_fee_bps)
}

test fee_rate_is_never_negative() {
  fee(1_000_000, -50) == 0
}
