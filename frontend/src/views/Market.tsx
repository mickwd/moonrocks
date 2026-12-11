import { feeOn, type Order, type Series } from "moonrocks-off-chain";
import { useState } from "react";

import { assetInfo, fmt, fmtAsset, optionSeries, parseAmount, shortAddress } from "../format.js";
import { useStore } from "../store.js";
import { Card, Empty, Expiry, SeriesName, TxButton } from "../ui.js";

// The premium market: every open order, and every open series behind them.

export function MarketView() {
  const { session, snapshot } = useStore();
  if (session === null || snapshot === null) return null;
  const scripts = session.moonrocks.protocol.scripts;
  const seriesById = new Map(snapshot.series.map((series) => [series.terms.series, series]));

  return (
    <>
      <Card
        title="Order book"
        hint="Options for sale. A fill pays the seller directly; an order can be filled in part."
      >
        {snapshot.orders.length === 0 ? (
          <Empty>No open orders. Write an option and list it from your portfolio.</Empty>
        ) : (
          <div className="list">
            {snapshot.orders.map((order) => {
              const id = optionSeries(order.terms.offered, scripts);
              return (
                <OrderRow
                  key={`${order.ref.txHash}#${order.ref.outputIndex}`}
                  order={order}
                  series={id === null ? undefined : seriesById.get(id)}
                />
              );
            })}
          </div>
        )}
      </Card>

      <Card
        title="Open series"
        hint="Every vault holds the full collateral of its options: there is nothing to liquidate and no price feed to trust."
      >
        {snapshot.series.length === 0 ? (
          <Empty>No vaults yet.</Empty>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Series</th>
                  <th>Expiry</th>
                  <th className="num">Outstanding</th>
                  <th className="num">Collateral in vault</th>
                  <th className="num">Strike paid in</th>
                </tr>
              </thead>
              <tbody>
                {snapshot.series.map((series) => (
                  <tr key={series.terms.series}>
                    <td>
                      <SeriesName terms={series.terms} />
                    </td>
                    <td>
                      <Expiry at={series.terms.expiry} />
                    </td>
                    <td className="num">{fmt(series.outstanding, 0)}</td>
                    <td className="num">
                      {fmtAsset(series.collateral, series.terms.underlying, scripts)}
                    </td>
                    <td className="num">
                      {fmtAsset(series.strikePaid, series.terms.strike, scripts)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </>
  );
}

function OrderRow({ order, series }: { order: Order; series: Series | undefined }) {
  const { session, snapshot, run } = useStore();
  const [text, setText] = useState("1");
  if (session === null || snapshot === null) return null;
  const scripts = session.moonrocks.protocol.scripts;
  const offered = assetInfo(order.terms.offered, scripts);
  const ask = assetInfo(order.terms.ask, scripts);
  const mine = session.address !== null && order.terms.seller === session.address;
  const expired = series !== undefined && snapshot.now >= series.terms.expiry;
  // An option whose vault is gone can no longer be exercised.
  const orphan = series === undefined && optionSeries(order.terms.offered, scripts) !== null;

  const amount = parseAmount(text, offered.decimals);
  const cost = amount === null ? null : amount * order.terms.unitPrice;
  const fee = cost === null ? null : feeOn(cost, snapshot.params?.tradeFeeBps ?? 0);
  // The price is per base unit of what is offered; show it per whole unit.
  const unitPrice = order.terms.unitPrice * 10n ** BigInt(offered.decimals);

  let why: string | null = null;
  if (snapshot.params?.paused) why = "The protocol is paused: no fills";
  else if (amount === null || amount <= 0n) why = "Enter how many to buy";
  else if (amount > order.available) why = "More than the order has left";

  const name = series === undefined ? offered.ticker : undefined;

  return (
    <div className="item">
      <div className="item-main">
        {series !== undefined ? (
          <SeriesName terms={series.terms} />
        ) : (
          <div className="series-name">
            <strong>{orphan ? "Option of a closed series" : name}</strong>
          </div>
        )}
        <div className="facts">
          <span>
            <span className="muted">Premium</span> {fmt(unitPrice, ask.decimals)} {ask.ticker}
          </span>
          <span>
            <span className="muted">Available</span> {fmt(order.available, offered.decimals)}
          </span>
          {series !== undefined && (
            <Expiry at={series.terms.expiry} />
          )}
          <span>
            <span className="muted">Seller</span>{" "}
            {mine ? "you" : <code>{shortAddress(order.terms.seller)}</code>}
          </span>
        </div>
      </div>
      <div className="item-action">
        {mine ? (
          <TxButton
            variant="ghost"
            onClick={() => void run("Cancel order", (s) => s.moonrocks.market.cancel(order))}
          >
            Cancel order
          </TxButton>
        ) : expired || orphan ? (
          <span className="muted small">Expired: nothing left to exercise</span>
        ) : (
          <>
            <div className="inline-form">
              <input
                className="input input-short"
                inputMode="decimal"
                aria-label="Amount to buy"
                value={text}
                onChange={(event) => setText(event.target.value)}
              />
              <TxButton
                why={why}
                onClick={() => {
                  if (amount === null) return;
                  void run(`Buy ${fmt(amount, offered.decimals)} option(s)`, (s) =>
                    s.moonrocks.market.buy(order, amount),
                  );
                }}
              >
                Buy
              </TxButton>
            </div>
            {cost !== null && fee !== null && cost > 0n && (
              <div className="muted small">
                {fmt(cost, ask.decimals)} {ask.ticker} to the seller + {fmt(fee, ask.decimals)}{" "}
                {ask.ticker} protocol fee
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}
