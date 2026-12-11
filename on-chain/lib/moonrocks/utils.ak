//// Small predicates shared by the vault and the market.

use aiken/collection/list
use cardano/address.{Address}
use cardano/assets.{Assets}
use cardano/transaction.{InlineDatum, Output}
use moonrocks/types.{Asset}

pub fn is_ada(asset: Asset) -> Bool {
  asset.policy == assets.ada_policy_id
}

/// Quantity of `asset` in `value` (lovelace when the asset is ada).
pub fn quantity(value: Assets, asset: Asset) -> Int {
  assets.quantity_of(value, asset.policy, asset.name)
}

/// Is there an output at exactly `to` (payment and stake credential) holding
/// at least `amount` of `asset` and carrying `tag` as its inline datum?
///
/// The tag is what prevents double satisfaction: two script inputs that each
/// demand a payment use different tags, so one output cannot pay for both.
pub fn paid(
  outputs: List<Output>,
  to: Address,
  asset: Asset,
  amount: Int,
  tag: Data,
) -> Bool {
  paid_with(outputs, to, asset, amount, 0, tag)
}

/// Like `paid`, for a payment that also hands back `lovelace`: the one output
/// holds `amount` of `asset` and `lovelace` on top of it. When the asset is
/// ada the two add up.
pub fn paid_with(
  outputs: List<Output>,
  to: Address,
  asset: Asset,
  amount: Int,
  lovelace: Int,
  tag: Data,
) -> Bool {
  let required_lovelace = if is_ada(asset) {
    amount + lovelace
  } else {
    lovelace
  }
  list.any(
    outputs,
    fn(output) {
      and {
        output.address == to,
        output.datum == InlineDatum(tag),
        quantity(output.value, asset) >= amount,
        assets.lovelace_of(output.value) >= required_lovelace,
      }
    },
  )
}
