# Governance

## Overview

Moonrocks has three levers, and they live in one place: a **Settings** UTxO of
IOG's [contracts-library](https://github.com/input-output-hk/contracts-library).

```aiken
pub type ProtocolParams {
  paused: Bool,          // no new vaults, no fills
  write_fee_bps: Int,    // on the collateral locked, in the underlying asset
  trade_fee_bps: Int,    // on the premium paid, in the ask asset
  treasury: Address,     // where both fees go
}
```

The `option` and `market` validators are parameterized by the settings NFT
(policy id and asset name). `Write` and `Buy` read the Settings UTxO as a
**reference input**; nothing else does.

Code: [`on-chain/lib/protocol_settings.ak`](../on-chain/lib/protocol_settings.ak)
(reading), [`off-chain/src/settings.ts`](../off-chain/src/settings.ts)
(launching, proposing, applying).

## The Settings instance

The Settings validator is the library's `settings_typed`, used as published: it
ships precompiled in `@contracts-library/meshjs` and is **not** in
`blueprint/plutus.json`. An instance is identified by:

- a one-shot **seed UTxO**, spent when it is launched;
- the **key** that may propose and apply changes;
- an **apply delay**: the minimum time between a proposal and its apply.

Its datum holds the `current` value, a `next` value when a change is pending,
and the time from which that change can be applied. The protocol's value is
`ProtocolSettings { params: ProtocolParams }`.

A change takes two transactions, both signed by the governance key:

1. **Propose**: sets `next` and the time it can be applied (the end of the
   proposal's validity range plus the apply delay).
2. **Apply**: once that time has passed, `next` becomes `current`.

With a non-zero apply delay every change is announced on chain before it takes
effect.

A deployment of Moonrocks *is* its Settings instance: applying a different
settings NFT to the validators gives different script hashes, so a different
policy id and different addresses.

## What governance can and cannot do

| Can | Cannot |
|-----|--------|
| Stop new vaults from being written (`paused`). | Stop a holder from exercising. |
| Stop orders from being filled (`paused`). | Stop a seller from cancelling an order. |
| Set the write and trade fees, up to 3%. | Charge more than 3%: the validators clamp the rate. |
| Send the fees to another treasury. | Stop a writer from retiring or reclaiming. |
| | Touch the collateral in any vault or the tokens in any order. |
| | Change the terms of an existing series or order. |

This is enforced by which redeemers read the Settings at all: `Exercise`,
`Retire`, `Reclaim`, `Cancel` and `Burn` never do. The vault's spend rules are
not even handed the parameters, and the validators' tests run an exercise, a
cancel and a burn with no Settings reference input in the transaction.

## Invariants

1. **A pause cannot lock anyone in.** Every way out of the protocol works
   whatever the Settings say, and even if the Settings UTxO were gone.
2. **Fees are capped on chain.** `fee = amount * clamp(bps, 0, 300) / 10000`: a
   bad or hostile value can neither overcharge nor produce a negative fee.
3. **The validators cannot be pointed at fake Settings.** The settings NFT comes
   from validator parameters, never from a datum or a redeemer. It is minted
   once, when the instance is launched from its seed UTxO, and the library's
   validator keeps it at the Settings script.
4. **A malformed Settings value fails safe.** If `current` does not decode as
   `ProtocolSettings`, `Write` and `Buy` fail; exits are unaffected.

## Known limits

- **A single key.** The published instance is governed by one key with no
  delay, which suits a testnet demo. A production deployment would launch its
  instance with a multisig or DAO credential and a delay of days; the
  validators need no change, only another Settings instance.
- **Pre-release dependency.** The contracts-library is beta and not audited.
  The Aiken package and the npm package are pinned to the same version and must
  be bumped together.
