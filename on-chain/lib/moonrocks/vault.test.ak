use aiken/fuzz
use aiken/interval
use cardano/address.{Address, Inline, Script, VerificationKey}
use cardano/assets.{add, from_asset, from_lovelace}
use cardano/transaction.{InlineDatum, Output, Transaction}
use helpers.{
  ada, holder_key, input, junk_policy, option_policy, out_ref, output, params,
  script_address, treasury, usd, usd_policy, wallet_input, writer_key,
}
use moonrocks/testing.{
  after_expiry, before_expiry, burned, call_datum, expiry, fee_output,
  fresh_put_vault, fresh_vault, minted, put_datum, series, spend_tx,
  strike_per_option, underlying_per_option, vault_output, vault_ref, vault_value,
  write_fee, write_tx, written,
}
use moonrocks/types.{Asset, Exercise, OptionDatum, Reclaim, Retire, VaultAction}
use moonrocks/vault.{
  option_name, validate_burn, validate_spend, validate_write, vault_name,
}
use protocol_settings.{ProtocolParams}

// ----------------------------------- WRITE -----------------------------------

fn write(tx: Transaction) -> Bool {
  validate_write(option_policy, testing.seed, params(False), tx)
}

fn valid_write() -> Transaction {
  write_tx(fresh_vault(), minted(written), [fee_output(write_fee)])
}

test write_call() {
  write(valid_write())
}

test write_put() {
  // 50 tUSD locked: the fee is 30 bps of it, paid in tUSD.
  let tag: Data = series()
  let fee = output(
    treasury,
    from_lovelace(1_200_000) |> add(usd_policy, usd.name, 150_000),
    InlineDatum(tag),
  )
  write(write_tx(fresh_put_vault(), minted(written), [fee]))
}

test write_with_no_fee_configured() {
  let free = ProtocolParams { ..params(False), write_fee_bps: 0 }
  validate_write(
    option_policy,
    testing.seed,
    free,
    write_tx(fresh_vault(), minted(written), []),
  )
}

test write_fails_when_paused() fail {
  validate_write(option_policy, testing.seed, params(True), valid_write())
}

test write_fails_without_the_seed() fail {
  write(Transaction { ..valid_write(), inputs: [wallet_input(out_ref(7))] })
}

test write_fails_for_another_seed() fail {
  // The seed in the redeemer is spent, but the tokens name another series.
  validate_write(
    option_policy,
    out_ref(7),
    params(False),
    Transaction { ..valid_write(), inputs: [wallet_input(out_ref(7))] },
  )
}

test write_fails_when_undercollateralized() fail {
  let vault = vault_output(call_datum(), vault_value(101_999_999, 0))
  write(write_tx(vault, minted(written), [fee_output(write_fee)]))
}

test write_fails_minting_more_than_backed() fail {
  write(write_tx(fresh_vault(), minted(written + 1), [fee_output(write_fee)]))
}

test write_fails_without_the_deposit() fail {
  // A token vault with all its collateral but less than the deposit in ada.
  let vault = vault_output(put_datum(), vault_value(1_500_000, 50_000_000))
  let tag: Data = series()
  let fee = output(
    treasury,
    from_lovelace(1_200_000) |> add(usd_policy, usd.name, 150_000),
    InlineDatum(tag),
  )
  write(write_tx(vault, minted(written), [fee]))
}

test write_fails_minting_two_vault_nfts() fail {
  let mint = from_asset(option_policy, option_name(series()), written)
    |> add(option_policy, vault_name(series()), 2)
  write(write_tx(fresh_vault(), mint, [fee_output(write_fee)]))
}

test write_fails_minting_another_token() fail {
  let mint = minted(written) |> add(option_policy, "extra", 1)
  write(write_tx(fresh_vault(), mint, [fee_output(write_fee)]))
}

test write_fails_minting_no_options() fail {
  let mint = from_asset(option_policy, vault_name(series()), 1)
  write(write_tx(fresh_vault(), mint, []))
}

test write_fails_when_fee_is_short() fail {
  write(write_tx(fresh_vault(), minted(written), [fee_output(write_fee - 1)]))
}

test write_fails_when_fee_is_untagged() fail {
  let fee = output(treasury, from_lovelace(write_fee), InlineDatum(Void))
  write(write_tx(fresh_vault(), minted(written), [fee]))
}

test write_fails_when_fee_goes_elsewhere() fail {
  let tag: Data = series()
  let fee = output(
    address.from_verification_key(holder_key),
    from_lovelace(write_fee),
    InlineDatum(tag),
  )
  write(write_tx(fresh_vault(), minted(written), [fee]))
}

test write_fails_when_vault_is_not_at_the_script() fail {
  let vault = Output {
    ..fresh_vault(),
    address: address.from_verification_key(writer_key),
  }
  write(write_tx(vault, minted(written), [fee_output(write_fee)]))
}

test write_fails_with_another_series_in_the_datum() fail {
  let datum = OptionDatum { ..call_datum(), series: "someone else's" }
  let vault = vault_output(datum, vault_value(102_000_000, 0))
  write(write_tx(vault, minted(written), [fee_output(write_fee)]))
}

test write_fails_when_already_expired() fail {
  let tx = Transaction {
    ..valid_write(),
    validity_range: interval.between(0, expiry),
  }
  write(tx)
}

test write_fails_without_an_upper_bound() fail {
  write(Transaction { ..valid_write(), validity_range: interval.after(0) })
}

test write_fails_with_same_underlying_and_strike() fail {
  let datum = OptionDatum { ..call_datum(), strike: ada }
  let vault = vault_output(datum, vault_value(102_000_000, 0))
  write(write_tx(vault, minted(written), [fee_output(write_fee)]))
}

test write_fails_with_a_free_strike() fail {
  let datum = OptionDatum { ..call_datum(), strike_per_option: 0 }
  let vault = vault_output(datum, vault_value(102_000_000, 0))
  write(write_tx(vault, minted(written), [fee_output(write_fee)]))
}

test write_fails_with_an_option_as_strike() fail {
  let datum = OptionDatum {
    ..call_datum(),
    strike: Asset { policy: option_policy, name: "o-other" },
  }
  let vault = vault_output(datum, vault_value(102_000_000, 0))
  write(write_tx(vault, minted(written), [fee_output(write_fee)]))
}

test write_fails_with_a_junk_token_in_the_vault() fail {
  let vault = vault_output(
    call_datum(),
    vault_value(102_000_000, 0) |> add(junk_policy, "junk", 1),
  )
  write(write_tx(vault, minted(written), [fee_output(write_fee)]))
}

test write_fails_with_a_reference_script_in_the_vault() fail {
  let vault = Output { ..fresh_vault(), reference_script: Some(junk_policy) }
  write(write_tx(vault, minted(written), [fee_output(write_fee)]))
}

test write_fails_with_a_datum_hash() fail {
  let vault = Output { ..fresh_vault(), datum: transaction.NoDatum }
  write(write_tx(vault, minted(written), [fee_output(write_fee)]))
}

// ----------------------------------- BURN ------------------------------------

test burn_options() {
  validate_burn(
    option_policy,
    Transaction { ..transaction.placeholder, mint: burned(5) },
  )
}

test burn_fails_when_anything_is_minted() fail {
  let mint = burned(5) |> add(option_policy, "extra", 1)
  validate_burn(option_policy, Transaction { ..transaction.placeholder, mint })
}

// ---------------------------------- EXERCISE ---------------------------------

fn spend(action: VaultAction, own: Output, tx: Transaction) -> Bool {
  expect InlineDatum(raw) = own.datum
  expect datum: OptionDatum = raw
  validate_spend(datum, action, own, tx)
}

/// The call vault after `options` were exercised out of a fresh one.
fn exercised(options: Int) -> Output {
  vault_output(
    call_datum(),
    vault_value(
      102_000_000 - options * underlying_per_option,
      options * strike_per_option,
    ),
  )
}

fn exercise(next: Output, options: Int) -> Bool {
  spend(
    Exercise,
    fresh_vault(),
    spend_tx(fresh_vault(), [next], burned(options), before_expiry, []),
  )
}

test exercise_some() {
  exercise(exercised(10), 10)
}

test exercise_all() {
  // Every option exercised: the deposit stays, so the vault needs no top-up.
  exercise(exercised(written), written)
}

test exercise_a_put() {
  // 10 puts: 5 tUSD leave, 10 ada come in.
  let next = vault_output(put_datum(), vault_value(12_000_000, 45_000_000))
  spend(
    Exercise,
    fresh_put_vault(),
    spend_tx(fresh_put_vault(), [next], burned(10), before_expiry, []),
  )
}

test exercise_twice() {
  // A partly exercised vault keeps honouring the rest.
  let next = exercised(25)
  spend(
    Exercise,
    exercised(10),
    spend_tx(exercised(10), [next], burned(15), before_expiry, []),
  )
}

test exercise_any_amount(options via fuzz.int_between(1, written)) {
  exercise(exercised(options), options)
}

test exercise_never_releases_more_than_burned(
  options via fuzz.int_between(1, 99),
) fail {
  // The strike of `options + 1` is paid, but only `options` are burned.
  let next = vault_output(
    call_datum(),
    vault_value(
      102_000_000 - ( options + 1 ) * underlying_per_option,
      ( options + 1 ) * strike_per_option,
    ),
  )
  exercise(next, options)
}

test exercise_never_underpays_the_strike(
  options via fuzz.int_between(1, written),
) fail {
  let next = vault_output(
    call_datum(),
    vault_value(
      102_000_000 - options * underlying_per_option,
      options * strike_per_option - 1,
    ),
  )
  exercise(next, options)
}

test exercise_fails_without_burning() fail {
  spend(
    Exercise,
    fresh_vault(),
    spend_tx(fresh_vault(), [exercised(10)], assets.zero, before_expiry, []),
  )
}

test exercise_fails_burning_another_series() fail {
  let mint = from_asset(option_policy, option_name("another series"), -10)
  spend(
    Exercise,
    fresh_vault(),
    spend_tx(fresh_vault(), [exercised(10)], mint, before_expiry, []),
  )
}

test exercise_fails_at_expiry() fail {
  // The range ends exactly at expiry: not entirely before it.
  let range = interval.between(100_000, expiry)
  spend(
    Exercise,
    fresh_vault(),
    spend_tx(fresh_vault(), [exercised(10)], burned(10), range, []),
  )
}

test exercise_fails_after_expiry() fail {
  spend(
    Exercise,
    fresh_vault(),
    spend_tx(fresh_vault(), [exercised(10)], burned(10), after_expiry, []),
  )
}

test exercise_fails_without_an_upper_bound() fail {
  let range = interval.after(100_000)
  spend(
    Exercise,
    fresh_vault(),
    spend_tx(fresh_vault(), [exercised(10)], burned(10), range, []),
  )
}

test exercise_fails_without_a_continuation() fail {
  spend(
    Exercise,
    fresh_vault(),
    spend_tx(fresh_vault(), [], burned(written), before_expiry, []),
  )
}

test exercise_fails_changing_the_terms() fail {
  // Same value, but the continuation makes the remaining options worthless.
  let datum = OptionDatum { ..call_datum(), strike_per_option: 900_000_000 }
  let next = vault_output(datum, exercised(10).value)
  exercise(next, 10)
}

test exercise_fails_changing_the_writer() fail {
  let datum = OptionDatum {
    ..call_datum(),
    writer: VerificationKey(holder_key),
  }
  let next = vault_output(datum, exercised(10).value)
  exercise(next, 10)
}

test exercise_fails_moving_the_vault() fail {
  let next = Output {
    ..exercised(10),
    address: address.from_verification_key(holder_key),
  }
  exercise(next, 10)
}

test exercise_fails_swapping_the_stake_credential() fail {
  // Same script, but the collateral would now stake to the exerciser.
  let next = Output {
    ..exercised(10),
    address: Address {
      payment_credential: Script(option_policy),
      stake_credential: Some(Inline(VerificationKey(holder_key))),
    },
  }
  exercise(next, 10)
}

test exercise_fails_adding_a_junk_token() fail {
  let next = Output {
    ..exercised(10),
    value: exercised(10).value |> add(junk_policy, "junk", 1),
  }
  exercise(next, 10)
}

test exercise_fails_adding_a_reference_script() fail {
  let next = Output { ..exercised(10), reference_script: Some(junk_policy) }
  exercise(next, 10)
}

test exercise_fails_on_a_vault_without_its_nft() fail {
  // Anyone can send a UTxO to the script with a copied datum. It is no vault.
  let fake = output(
    script_address(option_policy),
    from_lovelace(102_000_000),
    InlineDatum(call_datum()),
  )
  spend(
    Exercise,
    fake,
    spend_tx(fake, [exercised(10)], burned(10), before_expiry, []),
  )
}

/// A vault where neither asset is ada: 10 units of "other" per option.
fn token_vault(lovelace: Int, held: Int, paid: Int) -> Output {
  let other = Asset { policy: junk_policy, name: "other" }
  let datum = OptionDatum {
    ..call_datum(),
    underlying: other,
    underlying_per_option: 10,
  }
  vault_output(
    datum,
    from_lovelace(lovelace)
      |> add(junk_policy, "other", held)
      |> add(usd_policy, usd.name, paid)
      |> add(option_policy, vault_name(series()), 1),
  )
}

test exercise_a_token_for_token_vault() {
  let own = token_vault(5_000_000, 1_000, 0)
  let next = token_vault(5_000_000, 900, 5_000_000)
  spend(Exercise, own, spend_tx(own, [next], burned(10), before_expiry, []))
}

test exercise_fails_draining_ada_from_a_token_vault() fail {
  // Neither asset is ada, so the lovelace of the vault must not shrink.
  let own = token_vault(5_000_000, 1_000, 0)
  let next = token_vault(4_999_999, 900, 5_000_000)
  spend(Exercise, own, spend_tx(own, [next], burned(10), before_expiry, []))
}

test exercise_one_burn_cannot_serve_two_vaults() fail {
  // A second genuine vault of another series is spent in the same
  // transaction. The burn names the first series only.
  let other_series = "another series, 28 bytes long"
  let other_datum = OptionDatum { ..call_datum(), series: other_series }
  let other_value = fn(lovelace: Int, paid: Int) {
    from_lovelace(lovelace)
      |> add(usd_policy, usd.name, paid)
      |> add(option_policy, vault_name(other_series), 1)
  }
  let other = vault_output(other_datum, other_value(102_000_000, 0))
  let other_next = vault_output(other_datum, other_value(92_000_000, 5_000_000))
  let tx = Transaction {
    ..spend_tx(
      fresh_vault(),
      [exercised(10), other_next],
      burned(10),
      before_expiry,
      [],
    ),
    inputs: [input(vault_ref, fresh_vault()), input(out_ref(3), other)],
  }
  spend(Exercise, fresh_vault(), tx) && spend(Exercise, other, tx)
}

// ----------------------------------- RETIRE ----------------------------------

/// The call vault after the writer retired `options` and took all the strike.
fn retired(options: Int) -> Output {
  vault_output(
    call_datum(),
    vault_value(102_000_000 - options * underlying_per_option, 0),
  )
}

test retire_unsold_options() {
  spend(
    Retire,
    fresh_vault(),
    spend_tx(
      fresh_vault(),
      [retired(40)],
      burned(40),
      before_expiry,
      [writer_key],
    ),
  )
}

test retire_collects_the_strike_paid_in() {
  // 10 were exercised; the writer retires 1 and takes the 5 tUSD paid in.
  let next = vault_output(call_datum(), vault_value(91_000_000, 0))
  spend(
    Retire,
    exercised(10),
    spend_tx(exercised(10), [next], burned(1), before_expiry, [writer_key]),
  )
}

test retire_fails_without_the_writer() fail {
  spend(
    Retire,
    fresh_vault(),
    spend_tx(
      fresh_vault(),
      [retired(40)],
      burned(40),
      before_expiry,
      [holder_key],
    ),
  )
}

test retire_fails_taking_more_than_retired() fail {
  spend(
    Retire,
    fresh_vault(),
    spend_tx(
      fresh_vault(),
      [retired(41)],
      burned(40),
      before_expiry,
      [writer_key],
    ),
  )
}

test retire_fails_without_burning() fail {
  spend(
    Retire,
    fresh_vault(),
    spend_tx(
      fresh_vault(),
      [retired(0)],
      assets.zero,
      before_expiry,
      [writer_key],
    ),
  )
}

test retire_by_a_script_writer() {
  // The writer is a script (a DAO, a multisig): its withdraw-0 approves.
  let dao = Script(junk_policy)
  let datum = OptionDatum { ..call_datum(), writer: dao }
  let own = vault_output(datum, vault_value(102_000_000, 0))
  let next = vault_output(datum, vault_value(62_000_000, 0))
  let tx = Transaction {
    ..spend_tx(own, [next], burned(40), before_expiry, []),
    withdrawals: [Pair(dao, 0)],
  }
  spend(Retire, own, tx)
}

// ---------------------------------- RECLAIM ----------------------------------

fn burned_nft() {
  from_asset(option_policy, vault_name(series()), -1)
}

test reclaim_after_expiry() {
  spend(
    Reclaim,
    exercised(10),
    spend_tx(exercised(10), [], burned_nft(), after_expiry, [writer_key]),
  )
}

test reclaim_fails_before_expiry() fail {
  spend(
    Reclaim,
    fresh_vault(),
    spend_tx(fresh_vault(), [], burned_nft(), before_expiry, [writer_key]),
  )
}

test reclaim_fails_at_expiry() fail {
  spend(
    Reclaim,
    fresh_vault(),
    spend_tx(
      fresh_vault(),
      [],
      burned_nft(),
      interval.after(expiry),
      [writer_key],
    ),
  )
}

test reclaim_fails_without_a_lower_bound() fail {
  spend(
    Reclaim,
    fresh_vault(),
    spend_tx(
      fresh_vault(),
      [],
      burned_nft(),
      interval.before(expiry * 2),
      [writer_key],
    ),
  )
}

test reclaim_fails_without_the_writer() fail {
  spend(
    Reclaim,
    fresh_vault(),
    spend_tx(fresh_vault(), [], burned_nft(), after_expiry, [holder_key]),
  )
}

test reclaim_fails_keeping_the_nft() fail {
  // Without the burn the NFT could front an unbacked vault later.
  spend(
    Reclaim,
    fresh_vault(),
    spend_tx(fresh_vault(), [], assets.zero, after_expiry, [writer_key]),
  )
}
