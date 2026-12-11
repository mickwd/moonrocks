# Demo script

A walkthrough for a live demo or a recorded video, about three and a half
minutes. Everything on screen is the web app (`just -f frontend/Justfile dev`).
The sandbox makes it repeatable: it needs no wallet and no funds, and time can
be moved forward. Each step below also works on preprod with two funded
wallets, if you prefer to show explorer links.

Have ready: the app open on the **Market** tab in **sandbox** mode, freshly
reloaded, and the repository's README in another tab.

## 0:00 The pitch, in one breath

> "Moonrocks is options on Cardano with no oracle, no margin and no
> liquidations. An option here is a native token, backed in full by collateral
> sitting in its own vault. Let me show you the whole life of one."

## 0:20 The market (Market tab)

Point at the two orders Bob, the option writer, has listed.

> "Bob wrote covered calls on ADA: each token is the right to buy 100 ADA for
> 50 tUSD, any time in the next seven days. He also wrote puts. He is selling
> them for a premium. Below, every open series and what its vault holds: 2,000
> ADA backing 20 calls. Nothing is under-collateralized, so there is nothing to
> liquidate and no price feed to trust."

Type `3` on the call order and press **Buy**.

> "I am Alice. I buy three calls. The premium goes straight to Bob, and one
> percent on top goes to the protocol treasury. That fee is read from a
> contracts-library Settings UTxO, as a reference input."

Point at the activity toast: fee and execution units of the real validator.

## 1:00 Exercising (Portfolio tab)

> "The options are in my wallet. They are plain native tokens: I could send
> them, or sell them on."

Press **Exercise** on the call (amount 1).

> "ADA went up, so I exercise one: the option is burned, 50 tUSD go into the
> vault, 100 ADA come out to me. The validator checked exactly that: it counts
> tokens. It never asked what ADA is worth."

Set a price and press **Sell** on another one.

> "And one I put back on the market at a higher premium."

## 1:40 Writing (Write tab)

Still as Alice, choose **Cash-secured put**, leave the defaults and press
**Lock collateral and mint**.

> "Anyone can be the writer. I lock tUSD and mint ten puts. The vault sits at
> the option script, but under my own stake key: when the collateral is ADA, it
> keeps earning my staking rewards."

The app moves to the portfolio: show the new vault under **Vaults you wrote**.

## 2:10 Governance, and what it cannot do (Protocol tab)

> "The protocol has three levers, all in that Settings UTxO: a pause flag, the
> two fees, and the treasury. The fees are capped at three percent by the
> validators themselves."

Press **Pause the protocol**. Go back to **Market**: the Buy buttons are off.

> "Paused: no new vaults, no new trades."

Go to **Portfolio** and press **Exercise** again. It goes through.

> "But I can still exercise. I can still cancel, retire and reclaim. Those
> paths never read the Settings, so governance can slow the protocol down and
> can never lock anyone in. That is tested on chain, off chain and end to end."

## 2:50 Expiry (sandbox banner)

Press **+7 days**. Switch **Acting as** to Bob, open **Portfolio**, press
**Reclaim everything** on the call vault.

> "A week later the options have expired. Bob takes back the ADA nobody
> exercised, plus every strike that was paid in. The vault's NFT is burned, and
> the series can never be reopened."

## 3:15 What is behind it (README tab)

> "Three Aiken validators with a hundred and one tests. A TypeScript library on
> MeshJS that the CLI, the web app and the tests all share, with a chain
> emulator that runs the real validators, which is what you just watched in the
> browser. An end-to-end run against a devnet node in CI on every push. And it
> is deployed on preprod: the addresses and policy ids are in the README.
> The business model is already in the contracts: a fee on collateral written
> and a fee on premiums traded. Moonrocks: options the chain can settle by
> itself."

## If something goes wrong live

- A transaction fails: read the toast aloud. It is the validator's or the
  library's own message, which is part of the point.
- The page was left open for long: reload it. The sandbox resets to the same
  starting state every time.
- On preprod, a block can take 20 to 60 seconds: keep talking over the
  "Waiting for a block" toast, or switch to the sandbox.
