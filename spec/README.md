# Protocol specification

This folder holds the **specification** of moonrocks: what the protocol
does and why it is safe, written as plain text (Markdown) for people to read.
Nothing in it is executed or built.

Use it to design a change before writing validators, and to review changes
against: if the code and the spec disagree, one of them is wrong.

## Conventions

- One document per protocol or feature (e.g. `options.md`). Add new ones next
  to it and list them below.
- Each document describes **actors**, **assets**, **validators** (parameters,
  datum, redeemer, and the rules they enforce), **transactions** (inputs,
  outputs, mint), and the **invariants** the protocol must keep.
- Keep the spec in step with the code: a pull request that changes a validator
  updates its spec in the same change.
- Formal, machine-checked specifications belong to the formal-methods
  component, not here. This folder is the human-readable source of intent.

## Documents

- [`options.md`](options.md): option vaults. Writing fully collateralized
  options, exercising, retiring and reclaiming them.
- [`market.md`](market.md): the premium market. Fixed-price sell orders with
  partial fills and the protocol's trade fee.
- [`governance.md`](governance.md): the Settings instance. What the protocol's
  parameters are, how they change, and what they can never do.
