//// On-chain state and actions of the Moonrocks options protocol.
//// See `spec/options.md` and `spec/market.md`.

use cardano/address.{Address, Credential}
use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference}

/// A native asset. Ada is `Asset { policy: "", name: "" }`.
pub type Asset {
  policy: PolicyId,
  name: AssetName,
}

/// The terms of one option series. Written once when the vault is created and
/// reproduced verbatim by every continuing output: nothing here ever changes.
///
/// One option token is the right to take `underlying_per_option` units of
/// `underlying` out of the vault by paying `strike_per_option` units of
/// `strike` into it, at any time before `expiry` (POSIX milliseconds).
pub type OptionDatum {
  /// Who wrote the option. May retire unsold options and reclaims the vault
  /// after expiry. A key authorizes by signing, a script by being invoked
  /// (withdraw-0), so a multisig, DAO or smart wallet can write options.
  writer: Credential,
  /// The asset locked as collateral and delivered on exercise.
  underlying: Asset,
  /// The asset paid on exercise.
  strike: Asset,
  underlying_per_option: Int,
  strike_per_option: Int,
  expiry: Int,
  /// Identifier of the series, derived from the seed UTxO spent at creation.
  /// Names both the vault NFT and the option token.
  series: ByteArray,
}

/// Redeemer of the option minting policy.
pub type OptionMint {
  /// Open a vault: mint its NFT and its option tokens.
  Write { seed: OutputReference }
  /// Burn option tokens or a vault NFT. Never mints.
  Burn
}

/// Redeemer for spending a vault.
pub type VaultAction {
  /// A holder burns option tokens, pays the strike and takes the underlying.
  Exercise
  /// The writer burns option tokens it still holds and takes back their
  /// collateral, along with any strike already paid in.
  Retire
  /// After expiry the writer takes everything and burns the vault NFT.
  Reclaim
}

/// A sell order: `offered` tokens for sale at `unit_price` units of `ask` each.
/// Immutable; a partial fill leaves the rest under the same datum.
pub type OrderDatum {
  /// Receives the payment. Its payment credential authorizes `Cancel`.
  seller: Address,
  offered: Asset,
  ask: Asset,
  unit_price: Int,
}

/// Redeemer for spending a sell order.
pub type OrderAction {
  /// Take some or all of the offered tokens, paying the seller and the fee.
  Buy
  /// The seller withdraws the order.
  Cancel
}
