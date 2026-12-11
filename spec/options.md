# Option vaults

## Overview

A **writer** locks collateral in a **vault** and receives fungible **option
tokens**. One option token is the right to take a fixed amount of the
**underlying** asset out of the vault by paying a fixed amount of the **strike**
asset into it, at any time before the **expiry**. Whoever holds the token holds
the right: it can be sold, split, sent or kept like any other native asset.

- Options are **American** (exercisable any time before expiry) and **physically
  settled** (the two assets really change hands).
- They are **fully collateralized**: from the block a vault is written until it
  expires, it holds the underlying of every option token in circulation. There
  is no margin, no liquidation and **no price oracle**: the validator never
  needs to know what anything is worth.
- A **call** and a **put** are the same contract. Locking ADA to be bought for
  tUSD is a covered call on ADA; locking tUSD to be bought for ADA is a
  cash-secured put on ADA.

A Settings instance of the
[contracts-library](https://github.com/input-output-hk/contracts-library)
governs the **opening** of vaults only: a pause flag, the write fee and the
treasury. A vault that exists never reads it again (see *Invariants*).

Code: [`on-chain/validators/option.ak`](../on-chain/validators/option.ak), a
thin wrapper over [`on-chain/lib/moonrocks/vault.ak`](../on-chain/lib/moonrocks/vault.ak).
Transactions: [`off-chain/src/options.ts`](../off-chain/src/options.ts).

## Actors

| Actor      | Role                                                                                   |
|------------|----------------------------------------------------------------------------------------|
| Writer     | Opens a vault, locks the collateral, receives the option tokens. May retire options it still holds and reclaims the vault after expiry. A key or a script (multisig, DAO, smart wallet). |
| Holder     | Whoever holds option tokens. Exercises them before expiry, or lets them expire.        |
| Governance | Owns the Settings instance: pause flag, write fee, treasury.                           |
| Treasury   | The address in the Settings that receives the write fee.                               |

## Assets

All under one policy: the hash of the `option` script, which is also the payment
credential of every vault.

- **Vault NFT**: asset name `"v" ++ series`. Exactly one per series, minted when
  the vault is written, burned when it is reclaimed. It never leaves the vault.
  A UTxO at the option script is a vault **only if** it holds the vault NFT its
  own datum names.
- **Option token**: asset name `"o" ++ series`. Fungible, minted once, together
  with the NFT. Burned on exercise and on retire; expired ones can be burned by
  their holder for nothing.
- **Series**: `series = first 28 bytes of blake2b_256(serialise(seed))`, where
  `seed` is an `OutputReference` spent by the transaction that writes the vault.
  A UTxO is spent once, so no two vaults ever share a series, and 1 + 28 bytes
  fit the 32-byte asset-name limit.
- **Collateral**: `underlying_per_option` units of the underlying asset for each
  option token in circulation.
- **Deposit**: lovelace the vault holds besides its collateral, at least
  `min_deposit` (2 ADA) when written. It pays the vault's min-UTxO for its whole
  life, so a holder who exercises never has to top it up. It is the writer's and
  comes back on reclaim.

## Validator `option`

One script, two purposes, so that the policy id is the vault's script hash.

Parameters:
- `settings_policy: PolicyId`: policy id of the settings NFT.
- `settings_token_name: AssetName`: its asset name.

Both come from validator parameters, never from a datum or a redeemer, so a
transaction cannot point the validator at a Settings UTxO of its own making.

### Datum

```aiken
pub type OptionDatum {
  writer: Credential,          // may retire and reclaim
  underlying: Asset,           // locked as collateral, delivered on exercise
  strike: Asset,               // paid on exercise
  underlying_per_option: Int,
  strike_per_option: Int,
  expiry: Int,                 // POSIX milliseconds
  series: ByteArray,           // names the vault NFT and the option token
}
```

`Asset { policy, name }`; ada is `Asset { policy: "", name: "" }`. The datum is
inline, written once, and reproduced byte for byte by every continuing output.

### Minting: `OptionMint = Write { seed } | Burn`

**`Write { seed }`** reads the Settings UTxO as a reference input and requires:

| # | Rule |
|---|------|
| 1 | The protocol is not paused. |
| 2 | `seed` is among the inputs. |
| 3 | Under this policy the transaction mints exactly two assets: `written > 0` of `"o" ++ series_of(seed)` and `1` of `"v" ++ series_of(seed)`. |
| 4 | One output holds the vault NFT. Its payment credential is this script and its datum is an inline `OptionDatum`. Its stake credential is free: the writer's own, so ada collateral keeps earning the writer's staking rewards. |
| 5 | The datum is well formed: `series == series_of(seed)`, `underlying != strike`, neither asset comes from this policy (no options on options or on vault NFTs), `underlying_per_option > 0`, `strike_per_option > 0`. |
| 6 | The whole validity range lies strictly before `expiry`. |
| 7 | The vault holds at least `written * underlying_per_option` of the underlying (plus `min_deposit` when the underlying is ada), and at least `min_deposit` lovelace. |
| 8 | The vault is **clean**: no reference script, and no asset other than ada, the underlying, the strike and its own NFT. |
| 9 | `fee = written * underlying_per_option * clamp(write_fee_bps, 0, 300) / 10000`, rounded down. If it is not zero, an output at exactly the treasury address holds at least `fee` of the underlying and carries `series` as its inline datum. |

**`Burn`** requires every quantity minted under this policy in the transaction
to be negative. It grants nothing by itself: what burning a token entitles to is
decided by the vault's spend rules.

### Spending: `VaultAction = Exercise | Retire | Reclaim`

Every spend first requires the input to hold the vault NFT its datum names.
Let `burned` be the number of this series' option tokens the transaction burns.
The **continuation** is the output holding the vault NFT; it must have the same
address (payment *and* stake credential), the same datum, and be clean.

| Action | Who | When | Must hold |
|--------|-----|------|-----------|
| `Exercise` | Anyone burning options | Validity range strictly before `expiry` | `burned > 0`. The continuation holds at least `underlying_in - burned * underlying_per_option` of the underlying and at least `strike_in + burned * strike_per_option` of the strike. If neither asset is ada, its lovelace does not go down. |
| `Retire` | Writer approves | Any time | `burned > 0`. The continuation holds at least `underlying_in - burned * underlying_per_option` of the underlying. The strike already paid in is the writer's and is not constrained. If neither asset is ada, its lovelace does not go down. |
| `Reclaim` | Writer approves | Validity range strictly after `expiry` | The vault NFT is burned (`-1`). No continuation: everything in the vault goes wherever the writer sends it. |

"Writer approves" is the contracts-library `authorization.is_authorized`: a key
credential must sign the transaction; a script credential must be invoked by it
(a zero-ada withdrawal from the script's reward account).

None of the three reads the Settings instance.

## Transactions

Amounts in the diagrams are per transaction; `N` is the number of options.

### Write

| | |
|---|---|
| Inputs | The seed UTxO (any UTxO of the writer) and whatever funds the collateral. |
| Reference inputs | The Settings UTxO. |
| Mint | `+N` option tokens, `+1` vault NFT (`Write { seed }`). |
| Outputs | The vault (collateral + deposit + NFT, inline `OptionDatum`); the fee to the treasury, tagged with `series`; the option tokens to the writer. |
| Validity | Upper bound before `expiry`. |

### Exercise

| | |
|---|---|
| Inputs | The vault (`Exercise`); the holder's option tokens and strike. |
| Mint | `-N` option tokens (`Burn`). |
| Outputs | The vault's continuation, with `N * underlying_per_option` less underlying and `N * strike_per_option` more strike; the underlying to the holder. |
| Validity | Upper bound before `expiry`. |

### Retire

| | |
|---|---|
| Inputs | The vault (`Retire`); the writer's unsold option tokens. |
| Mint | `-N` option tokens (`Burn`). |
| Outputs | The vault's continuation, with up to `N * underlying_per_option` less underlying and any amount of the strike taken out; both to the writer. |
| Signatures | The writer's key, or the writer script's withdrawal. |

### Reclaim

| | |
|---|---|
| Inputs | The vault (`Reclaim`). |
| Mint | `-1` vault NFT, and optionally expired option tokens the writer holds (`Burn`). |
| Outputs | Everything the vault held, to the writer. |
| Validity | Lower bound after `expiry`. |
| Signatures | The writer's key, or the writer script's withdrawal. |

### Burn

A holder burns expired option tokens (`Burn`) to clean a wallet. No vault is
spent and nothing is received.

## Invariants

1. **Full collateral.** For every series, until its expiry, the vault holds at
   least `underlying_per_option` of the underlying per option token in
   circulation. `Write` establishes it; `Exercise` and `Retire` let out at most
   the collateral of the tokens they burn; nothing else lets underlying out
   before expiry, and option tokens are never minted again.
2. **An option can always be exercised before expiry.** `Exercise` reads no
   Settings, needs no signature but the holder's own, and cannot be blocked by
   the writer or by governance. A pause stops new vaults; it cannot lock anyone
   in or out of an existing one.
3. **The writer always gets out.** `Retire` (for options it holds) and `Reclaim`
   (after expiry) read no Settings either.
4. **The terms never change.** Every continuation reproduces the datum and the
   full address. The stake credential cannot be swapped by whoever exercises.
5. **A series is unique.** Its id commits to a spent UTxO, its NFT is minted
   once and dies with the vault. A reclaimed series can never be reopened, so
   leftover option tokens can never claim a new vault.
6. **Only genuine vaults are vaults.** The spend rules require the NFT named by
   the datum, and the NFT is only ever minted into an output `Write` validated.
   Sending arbitrary UTxOs with made-up datums to the script address creates
   nothing an option token can be exercised against.
7. **Fees are bounded.** Whatever the Settings say, the write fee rate is
   clamped to `[0, 3%]` by the validator.
8. **No double satisfaction.** A vault's checks count only its own series'
   burned tokens and its own continuation, found by its unique NFT. The fee
   payment is tagged with the series, so one output cannot pay the fee of two
   vaults written in one transaction, nor stand for another script's payment.
9. **No bloat.** A vault never carries foreign tokens or a reference script, so
   nobody can raise its min-UTxO or make it expensive to spend.

## Known limits

- **Rounding to the ledger minimum.** A fee paid in ada must sit in an output
  that satisfies min-UTxO (about 1 ADA), so small write fees round up to it.
  The validator checks "at least", so this is always accepted.
- **Expired options are worth nothing, by design.** A holder who does not
  exercise before the expiry loses the right; the wallet or front end should
  make the date hard to miss.
- **Time is the ledger's.** `Exercise` must be valid strictly before the expiry
  and `Reclaim` strictly after it; a transaction built in the last seconds may
  miss its window and has to be rebuilt.
- **Discovery is off-chain.** Finding every vault means listing the policy's
  assets and looking up each NFT. Fine at demo scale; an indexer's job beyond.
- **The demo token is a faucet.** `demo_token` (the tUSD used in the demo) lets
  anyone mint. No Moonrocks validator depends on it; it exists so that anyone
  can try the protocol on a test network.
