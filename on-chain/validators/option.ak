//// The option vault: minting policy of a series and spending validator of its
//// collateral, in one script so the policy id is the vault's script hash.
//// A thin wrapper over the logic in `moonrocks/vault.ak`.

use cardano/assets.{AssetName, PolicyId}
use cardano/transaction.{OutputReference, Transaction, find_input}
use helpers.{
  option_policy, params, settings_policy, settings_token_name, with_settings,
}
use moonrocks/testing.{
  before_expiry, burned, call_datum, fee_output, fresh_vault, minted, seed,
  spend_tx, vault_output, vault_ref, vault_value, write_fee, write_tx, written,
}
use moonrocks/types.{
  Burn, Exercise, OptionDatum, OptionMint, VaultAction, Write,
}
use moonrocks/vault
use protocol_settings

/// Parameterized by the Settings instance that governs new vaults (pause flag,
/// write fee, treasury). Existing vaults never read it.
validator option(settings_policy: PolicyId, settings_token_name: AssetName) {
  mint(redeemer: OptionMint, policy_id: PolicyId, self: Transaction) {
    when redeemer is {
      Write { seed } -> {
        let params = protocol_settings.read(
          self,
          settings_policy,
          settings_token_name,
        )
        vault.validate_write(policy_id, seed, params, self)
      }
      Burn -> vault.validate_burn(policy_id, self)
    }
  }

  spend(
    datum: Option<OptionDatum>,
    redeemer: VaultAction,
    own_ref: OutputReference,
    self: Transaction,
  ) {
    expect Some(option_datum) = datum
    expect Some(own_input) = find_input(self.inputs, own_ref)
    vault.validate_spend(option_datum, redeemer, own_input.output, self)
  }

  else(_) {
    fail
  }
}

// --------------------------------- TESTS --------------------------------------
// The rules themselves are tested in lib/moonrocks/vault.test.ak. These check
// the wiring: the Settings instance is read, and the datum is required.

fn mint_with(tx: Transaction) -> Bool {
  option.mint(
    settings_policy,
    settings_token_name,
    Write { seed },
    option_policy,
    tx,
  )
}

fn valid_write() -> Transaction {
  write_tx(fresh_vault(), minted(written), [fee_output(write_fee)])
}

test write_reads_the_settings() {
  mint_with(valid_write() |> with_settings(params(False)))
}

test write_fails_when_the_settings_say_paused() fail {
  mint_with(valid_write() |> with_settings(params(True)))
}

test write_fails_without_the_settings_reference() fail {
  mint_with(valid_write())
}

test burn_needs_no_settings() {
  option.mint(
    settings_policy,
    settings_token_name,
    Burn,
    option_policy,
    Transaction { ..transaction.placeholder, mint: burned(3) },
  )
}

test exercise_needs_no_settings() {
  // No reference input at all: a vault outlives its Settings instance.
  let next = vault_output(call_datum(), vault_value(92_000_000, 5_000_000))
  option.spend(
    settings_policy,
    settings_token_name,
    Some(call_datum()),
    Exercise,
    vault_ref,
    spend_tx(fresh_vault(), [next], burned(10), before_expiry, []),
  )
}

test spend_fails_without_a_datum() fail {
  let next = vault_output(call_datum(), vault_value(92_000_000, 5_000_000))
  option.spend(
    settings_policy,
    settings_token_name,
    None,
    Exercise,
    vault_ref,
    spend_tx(fresh_vault(), [next], burned(10), before_expiry, []),
  )
}
