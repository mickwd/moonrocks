//// Option vaults: validation logic.
//// See `spec/options.md`. `validators/option.ak` is a thin wrapper over the
//// functions in this module.
////
//// A vault is one UTxO at the option script holding the collateral of one
//// series, identified by a one-shot vault NFT. The option tokens of the series
//// are fungible and minted once, together with the NFT. Every option token in
//// circulation is backed in full: the vault never holds less than
//// `underlying_per_option` for each of them until it expires.

use aiken/cbor
use aiken/collection/dict
use aiken/collection/list
use aiken/crypto.{blake2b_256}
use aiken/interval.{is_entirely_after, is_entirely_before}
use aiken/primitive/bytearray
use cardano/address.{Script}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{InlineDatum, Output, OutputReference, Transaction}
use contracts_library/authorization
use moonrocks/types.{Exercise, OptionDatum, Reclaim, Retire, VaultAction}
use moonrocks/utils.{is_ada, paid, quantity}
use protocol_settings.{ProtocolParams}

/// Prefix of the option token's asset name.
pub const option_prefix = "o"

/// Prefix of the vault NFT's asset name.
pub const vault_prefix = "v"

/// Lovelace every vault holds on top of its collateral. It covers the min-UTxO
/// of the vault for its whole life, so whoever exercises never has to top it
/// up. The writer gets it back on reclaim.
pub const min_deposit = 2_000_000

/// The series identifier: the first 28 bytes of
/// `blake2b_256(serialise_data(seed))`. The seed is spent when the vault is
/// written, so no two vaults ever share a series.
pub fn series_of(seed: OutputReference) -> ByteArray {
  seed |> cbor.serialise |> blake2b_256 |> bytearray.take(28)
}

pub fn option_name(series: ByteArray) -> AssetName {
  bytearray.concat(option_prefix, series)
}

pub fn vault_name(series: ByteArray) -> AssetName {
  bytearray.concat(vault_prefix, series)
}

/// A vault holds only ada, its two series assets and its own NFT, and never a
/// reference script. Nobody can bloat it with tokens it would then have to
/// carry around.
pub fn is_clean(output: Output, datum: OptionDatum, policy: PolicyId) -> Bool {
  let nft = vault_name(datum.series)
  output.reference_script == None && list.all(
    assets.flatten(output.value),
    fn(entry) {
      let (entry_policy, entry_name, _) = entry
      or {
        entry_policy == assets.ada_policy_id,
        entry_policy == datum.underlying.policy && entry_name == datum.underlying.name,
        entry_policy == datum.strike.policy && entry_name == datum.strike.name,
        entry_policy == policy && entry_name == nft,
      }
    },
  )
}

// ----------------------------------- MINT -----------------------------------

/// Full validation of `Write`: open a vault and mint its option tokens.
///
/// > [!WARNING]
/// > Fails the transaction (never returns `False`) when the seed is not spent,
/// > when anything but the series' NFT and option token is minted under the
/// > policy, or when the vault output or its datum is malformed.
pub fn validate_write(
  policy: PolicyId,
  seed: OutputReference,
  params: ProtocolParams,
  tx: Transaction,
) -> Bool {
  let Transaction { inputs, outputs, mint, validity_range, .. } = tx

  // New vaults stop while the protocol is paused.
  expect !params.paused

  // The seed makes the series one-shot.
  expect list.any(inputs, fn(input) { input.output_reference == seed })
  let series = series_of(seed)
  let nft = vault_name(series)

  // Exactly the option tokens and one vault NFT, and nothing else of ours.
  // Asset names are sorted and "o" < "v".
  expect [Pair(option_token, written),
        Pair(nft_token, 1)] = mint |> assets.tokens(policy) |> dict.to_pairs
  expect option_token == option_name(series)
  expect nft_token == nft
  expect written > 0

  // The NFT sits in the vault, at this script, under an inline datum.
  expect Some(vault) = list.find(
    outputs,
    fn(output) { assets.quantity_of(output.value, policy, nft) == 1 },
  )
  expect vault.address.payment_credential == Script(policy)
  expect InlineDatum(raw_datum) = vault.datum
  expect datum: OptionDatum = raw_datum

  // Well-formed terms. Options on vault NFTs or on other options are refused:
  // neither series asset may come from this policy.
  expect datum.series == series
  expect datum.underlying != datum.strike
  expect datum.underlying.policy != policy
  expect datum.strike.policy != policy
  expect datum.underlying_per_option > 0
  expect datum.strike_per_option > 0

  // Not already expired: the transaction must land strictly before expiry.
  expect is_entirely_before(validity_range, datum.expiry)

  // Fully collateralized from the first block, plus the deposit.
  let collateral = written * datum.underlying_per_option
  let required_underlying = if is_ada(datum.underlying) {
    collateral + min_deposit
  } else {
    collateral
  }
  expect quantity(vault.value, datum.underlying) >= required_underlying
  expect assets.lovelace_of(vault.value) >= min_deposit
  expect is_clean(vault, datum, policy)

  // The write fee, in the underlying asset, tagged with the series.
  let fee = protocol_settings.fee(collateral, params.write_fee_bps)
  let tag: Data = series
  fee == 0 || paid(outputs, params.treasury, datum.underlying, fee, tag)
}

/// Full validation of `Burn`: every token of the policy in the mint field is
/// being burned. What a burn entitles its holder to is decided by the vault.
pub fn validate_burn(policy: PolicyId, tx: Transaction) -> Bool {
  tx.mint
    |> assets.tokens(policy)
    |> dict.to_pairs
    |> list.all(fn(entry) { entry.2nd < 0 })
}

// ----------------------------------- SPEND ----------------------------------

/// Full validation of a vault spend. `own_input` is the vault being spent and
/// `datum` its decoded datum.
///
/// > [!CAUTION]
/// > Only a UTxO holding the vault NFT named by its own datum is a vault. The
/// > NFT is minted once, into a vault checked by `validate_write`, never leaves
/// > it except to be burned, and every continuation reproduces the datum, so
/// > its presence proves the datum is the one written.
pub fn validate_spend(
  datum: OptionDatum,
  action: VaultAction,
  own_input: Output,
  tx: Transaction,
) -> Bool {
  let  
      Transaction {
        outputs,
        mint,
        validity_range,
        extra_signatories,
        withdrawals,
        ..
      }
    = tx

  expect Script(policy) = own_input.address.payment_credential
  let nft = vault_name(datum.series)
  expect assets.quantity_of(own_input.value, policy, nft) == 1

  let burned = 0 - assets.quantity_of(mint, policy, option_name(datum.series))
  let writer_approves = authorization.is_authorized(
    datum.writer,
    extra_signatories,
    withdrawals,
  )

  when action is {
    Exercise -> {
      expect burned > 0
      // The whole validity range lies before expiry.
      expect is_entirely_before(validity_range, datum.expiry)
      let next = continuation(own_input, datum, policy, outputs)
      and {
        // At most the collateral of the burned options leaves...
        quantity(next.value, datum.underlying) >= quantity(
          own_input.value,
          datum.underlying,
        ) - burned * datum.underlying_per_option,
        // ...and their strike is paid in.
        quantity(next.value, datum.strike) >= quantity(
          own_input.value,
          datum.strike,
        ) + burned * datum.strike_per_option,
        is_ada(datum.underlying) || is_ada(datum.strike) || assets.lovelace_of(
          next.value,
        ) >= assets.lovelace_of(own_input.value),
      }
    }

    Retire -> {
      expect writer_approves
      expect burned > 0
      let next = continuation(own_input, datum, policy, outputs)
      and {
        // The collateral of the burned options leaves. The strike already
        // paid in belongs to the writer and is not constrained.
        quantity(next.value, datum.underlying) >= quantity(
          own_input.value,
          datum.underlying,
        ) - burned * datum.underlying_per_option,
        is_ada(datum.underlying) || is_ada(datum.strike) || assets.lovelace_of(
          next.value,
        ) >= assets.lovelace_of(own_input.value),
      }
    }

    Reclaim -> and {
        writer_approves,
        // Strictly after expiry, so no option can still be exercised.
        is_entirely_after(validity_range, datum.expiry),
        // The NFT dies with the vault: it can never front another one.
        assets.quantity_of(mint, policy, nft) == -1,
      }
  }
}

/// The vault's continuing output: the one holding its NFT. It must keep the
/// full address (so the stake credential cannot be swapped) and the datum, and
/// stay clean.
fn continuation(
  own_input: Output,
  datum: OptionDatum,
  policy: PolicyId,
  outputs: List<Output>,
) -> Output {
  let nft = vault_name(datum.series)
  expect Some(next) = list.find(
    outputs,
    fn(output) { assets.quantity_of(output.value, policy, nft) == 1 },
  )
  expect next.address == own_input.address
  expect next.datum == own_input.datum
  expect is_clean(next, datum, policy)
  next
}
