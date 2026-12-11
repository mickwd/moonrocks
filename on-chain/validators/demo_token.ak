//// TEST ONLY. A faucet policy for the preprod demo: anyone can mint or burn
//// any amount, so anyone can get tokens to write, trade and exercise options
//// with. It protects nothing and no Moonrocks validator depends on it.

use cardano/assets.{PolicyId}
use cardano/transaction.{Transaction}

validator demo_token {
  mint(_redeemer: Data, _policy_id: PolicyId, _self: Transaction) {
    True
  }

  else(_) {
    fail
  }
}
