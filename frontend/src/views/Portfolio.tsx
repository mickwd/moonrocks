import {
  ADA,
  assetOf,
  demoAsset,
  mintDemoTokens,
  type Order,
  quantityOf,
  type Series,
} from "moonrocks-off-chain";
import { useState } from "react";

import {
  assetInfo,
  describeSeries,
  fmt,
  fmtAsset,
  optionSeries,
  parseAmount,
  parseCount,
  short,
} from "../format.js";
import { useStore } from "../store.js";
import { Card, Empty, Expiry, SeriesName, TxButton } from "../ui.js";

// What the connected wallet holds, wrote and listed, and what it can do with it.

export function PortfolioView() {
  const { session, snapshot, run } = useStore();
  if (session === null || snapshot === null) return null;
  if (session.address === null) {
    return (
      <Card title="Portfolio">
        <Empty>Connect a wallet to see your options, vaults and orders.</Empty>
      </Card>
    );
  }
  const scripts = session.moonrocks.protocol.scripts;
  const tusd = demoAsset(scripts);
  const seriesById = new Map(snapshot.series.map((series) => [series.terms.series, series]));

  // Option tokens in the wallet, by series.
  const holdings = Object.entries(snapshot.balance)
    .filter(([unit, quantity]) => unit !== "lovelace" && quantity > 0n)
    .map(([unit, quantity]) => ({ id: optionSeries(assetOf(unit), scripts), quantity }))
    .filter((holding): holding is { id: string; quantity: bigint } => holding.id !== null);
  const heldOf = (id: string) => holdings.find((holding) => holding.id === id)?.quantity ?? 0n;

  const written = snapshot.series.filter(
    (series) => series.terms.writer.kind === "key" && series.terms.writer.hash === session.keyHash,
  );
  const myOrders = snapshot.orders.filter((order) => order.terms.seller === session.address);

  return (
    <>
      <Card
        title="Wallet"
        aside={
          <TxButton
            variant="ghost"
            onClick={() =>
              void run("Mint 1,000 demo tUSD", (s) =>
                mintDemoTokens(s.moonrocks.protocol, 1_000_000_000n),
              )
            }
          >
            Get 1,000 demo tUSD
          </TxButton>
        }
      >
        <div className="stats">
          <div className="stat">
            <span className="muted small">ADA</span>
            <strong>{fmt(quantityOf(snapshot.balance, ADA), 6, 2)}</strong>
          </div>
          <div className="stat">
            <span className="muted small">tUSD (demo)</span>
            <strong>{fmt(quantityOf(snapshot.balance, tusd), 6, 2)}</strong>
          </div>
          <div className="stat">
            <span className="muted small">Option series held</span>
            <strong>{holdings.length}</strong>
          </div>
          <div className="stat">
            <span className="muted small">Vaults written</span>
            <strong>{written.length}</strong>
          </div>
        </div>
      </Card>

      <Card
        title="Options you hold"
        hint="Exercise before expiry: burn the option, pay the strike, take the underlying. Or sell it on."
      >
        {holdings.length === 0 ? (
          <Empty>No options yet. Buy some on the market, or write your own.</Empty>
        ) : (
          <div className="list">
            {holdings.map((holding) => {
              const series = seriesById.get(holding.id);
              return series === undefined ? (
                <div className="item" key={holding.id}>
                  <div className="item-main">
                    <strong>Closed series</strong>
                    <div className="muted small">
                      {fmt(holding.quantity, 0)} option(s) of <code>{short(holding.id)}</code>: its
                      vault was reclaimed, they are worth nothing.
                    </div>
                  </div>
                  <div className="item-action">
                    <TxButton
                      variant="ghost"
                      onClick={() =>
                        void run("Burn expired options", (s) =>
                          s.moonrocks.vaults.burn(holding.id, holding.quantity),
                        )
                      }
                    >
                      Burn
                    </TxButton>
                  </div>
                </div>
              ) : (
                <HoldingRow key={holding.id} series={series} held={holding.quantity} />
              );
            })}
          </div>
        )}
      </Card>

      <Card
        title="Vaults you wrote"
        hint="Retire options you still hold to unlock their collateral at any time. After expiry, reclaim everything left."
      >
        {written.length === 0 ? (
          <Empty>You have not written any options.</Empty>
        ) : (
          <div className="list">
            {written.map((series) => (
              <VaultRow key={series.terms.series} series={series} held={heldOf(series.terms.series)} />
            ))}
          </div>
        )}
      </Card>

      <Card title="Your orders">
        {myOrders.length === 0 ? (
          <Empty>No open orders.</Empty>
        ) : (
          <div className="list">
            {myOrders.map((order) => (
              <MyOrderRow
                key={`${order.ref.txHash}#${order.ref.outputIndex}`}
                order={order}
                series={seriesById.get(optionSeries(order.terms.offered, scripts) ?? "")}
              />
            ))}
          </div>
        )}
      </Card>
    </>
  );
}

function HoldingRow({ series, held }: { series: Series; held: bigint }) {
  const { session, snapshot, run } = useStore();
  const [amountText, setAmountText] = useState("1");
  const [priceText, setPriceText] = useState("5");
  if (session === null || snapshot === null) return null;
  const { terms } = series;
  const scripts = session.moonrocks.protocol.scripts;
  const view = describeSeries(terms, scripts);
  const strike = assetInfo(terms.strike, scripts);
  const expired = snapshot.now >= terms.expiry;
  const amount = parseCount(amountText);
  const price = parseAmount(priceText);

  const tooMany = amount !== null && amount > held ? "More than you hold" : null;
  const noAmount = amount === null ? "Enter how many" : null;
  const strikeDue = amount === null ? null : amount * terms.strikePerOption;
  const strikeHeld = quantityOf(snapshot.balance, terms.strike);
  let whyExercise: string | null = noAmount ?? tooMany;
  if (whyExercise === null && expired) whyExercise = "The series has expired";
  if (whyExercise === null && strikeDue !== null && strikeDue > strikeHeld) {
    whyExercise = `Exercising takes ${fmt(strikeDue, strike.decimals)} ${strike.ticker}`;
  }
  let whySell: string | null = noAmount ?? tooMany;
  if (whySell === null && (price === null || price <= 0n)) whySell = "Enter a premium";

  return (
    <div className="item">
      <div className="item-main">
        <SeriesName terms={terms} />
        <div className="facts">
          <span>
            <span className="muted">You hold</span> {fmt(held, 0)}
          </span>
          <Expiry at={terms.expiry} />
          <span>
            <span className="muted">Exercising 1</span> pay {view.pays}, get {view.gets}
          </span>
        </div>
      </div>
      <div className="item-action">
        <div className="inline-form">
          <input
            className="input input-short"
            inputMode="numeric"
            aria-label="Number of options"
            value={amountText}
            onChange={(event) => setAmountText(event.target.value)}
          />
          <TxButton
            why={whyExercise}
            onClick={() => {
              if (amount === null) return;
              void run(`Exercise ${fmt(amount, 0)} option(s)`, (s) =>
                s.moonrocks.vaults.exercise(series, amount),
              );
            }}
          >
            Exercise
          </TxButton>
        </div>
        <div className="inline-form">
          <span className="muted small">at</span>
          <input
            className="input input-short"
            inputMode="decimal"
            aria-label="Premium in ADA per option"
            value={priceText}
            onChange={(event) => setPriceText(event.target.value)}
          />
          <span className="muted small">ADA each</span>
          <TxButton
            variant="ghost"
            why={whySell}
            onClick={() => {
              if (amount === null || price === null) return;
              void run(`List ${fmt(amount, 0)} option(s) for sale`, (s) =>
                s.moonrocks.market.sell({
                  offered: s.moonrocks.vaults.optionAsset(terms.series),
                  amount,
                  ask: ADA,
                  unitPrice: price,
                }),
              );
            }}
          >
            Sell
          </TxButton>
        </div>
      </div>
    </div>
  );
}

function VaultRow({ series, held }: { series: Series; held: bigint }) {
  const { session, snapshot, run } = useStore();
  const [amountText, setAmountText] = useState(held > 0n ? held.toString() : "1");
  if (session === null || snapshot === null) return null;
  const { terms } = series;
  const scripts = session.moonrocks.protocol.scripts;
  const expired = snapshot.now >= terms.expiry;
  const amount = parseCount(amountText);

  let whyRetire: string | null = null;
  if (held === 0n) whyRetire = "You hold none of these options: cancel an order to get them back";
  else if (amount === null) whyRetire = "Enter how many";
  else if (amount > held) whyRetire = "More than you hold";

  return (
    <div className="item">
      <div className="item-main">
        <SeriesName terms={terms} />
        <div className="facts">
          <Expiry at={terms.expiry} />
          <span>
            <span className="muted">Outstanding</span> {fmt(series.outstanding, 0)}
          </span>
          <span>
            <span className="muted">In your wallet</span> {fmt(held, 0)}
          </span>
        </div>
        <div className="facts">
          <span>
            <span className="muted">Collateral in vault</span>{" "}
            {fmtAsset(series.collateral, terms.underlying, scripts)}
          </span>
          <span>
            <span className="muted">Strike paid in</span>{" "}
            {fmtAsset(series.strikePaid, terms.strike, scripts)}
          </span>
          <span>
            <span className="muted">Deposit</span> {fmt(series.deposit)} ADA
          </span>
        </div>
      </div>
      <div className="item-action">
        {expired ? (
          <TxButton
            onClick={() =>
              void run("Reclaim vault", (s) =>
                s.moonrocks.vaults.reclaim(series, { burnOptions: held }),
              )
            }
          >
            Reclaim everything
          </TxButton>
        ) : (
          <>
            <div className="inline-form">
              <input
                className="input input-short"
                inputMode="numeric"
                aria-label="Options to retire"
                value={amountText}
                onChange={(event) => setAmountText(event.target.value)}
              />
              <TxButton
                variant="ghost"
                why={whyRetire}
                onClick={() => {
                  if (amount === null) return;
                  void run(`Retire ${fmt(amount, 0)} option(s)`, (s) =>
                    s.moonrocks.vaults.retire(series, amount, { takeStrike: true }),
                  );
                }}
              >
                Retire
              </TxButton>
            </div>
            <span className="muted small">
              Burns options you hold, unlocks their collateral and collects the strike paid in.
            </span>
          </>
        )}
      </div>
    </div>
  );
}

function MyOrderRow({ order, series }: { order: Order; series: Series | undefined }) {
  const { session, run } = useStore();
  if (session === null) return null;
  const scripts = session.moonrocks.protocol.scripts;
  const offered = assetInfo(order.terms.offered, scripts);
  const ask = assetInfo(order.terms.ask, scripts);
  const unitPrice = order.terms.unitPrice * 10n ** BigInt(offered.decimals);
  return (
    <div className="item">
      <div className="item-main">
        {series !== undefined ? <SeriesName terms={series.terms} compact /> : <strong>{offered.ticker}</strong>}
        <div className="facts">
          <span>
            <span className="muted">For sale</span> {fmt(order.available, offered.decimals)}
          </span>
          <span>
            <span className="muted">Premium</span> {fmt(unitPrice, ask.decimals)} {ask.ticker} each
          </span>
        </div>
      </div>
      <div className="item-action">
        <TxButton
          variant="ghost"
          onClick={() => void run("Cancel order", (s) => s.moonrocks.market.cancel(order))}
        >
          Cancel
        </TxButton>
      </div>
    </div>
  );
}
