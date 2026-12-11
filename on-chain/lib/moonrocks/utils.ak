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
  list.any(
    outputs,
    fn(output) {
      output.address == to && output.datum == InlineDatum(tag) && quantity(
        output.value,
        asset,
      ) >= amount
    },
  )
}
