import { ADA, demoAsset, feeOn, MIN_DEPOSIT, quantityOf, type WriteTerms } from "moonrocks-off-chain";
import { useState } from "react";

import { dateTime, fmt, parseAmount, parseCount } from "../format.js";
import { useStore } from "../store.js";
import { Card, Field, Kind, Row, TxButton } from "../ui.js";

// Writing options: lock the collateral of every option, mint them, done.

const HOUR = 3_600_000;
const EXPIRIES = [
  { label: "1 hour", ms: HOUR },
  { label: "1 day", ms: 24 * HOUR },
  { label: "7 days", ms: 7 * 24 * HOUR },
  { label: "30 days", ms: 30 * 24 * HOUR },
] as const;

export function WriteView({ onWritten }: { onWritten: () => void }) {
  const { session, snapshot, run } = useStore();
  const [kind, setKind] = useState<"CALL" | "PUT">("CALL");
  const [size, setSize] = useState("100");
  const [price, setPrice] = useState("0.5");
  const [count, setCount] = useState("10");
  const [expiryIn, setExpiryIn] = useState<number>(7 * 24 * HOUR);
  if (session === null || snapshot === null) return null;
  const scripts = session.moonrocks.protocol.scripts;
  const tusd = demoAsset(scripts);

  const adaPerOption = parseAmount(size);
  const tusdPerAda = parseAmount(price);
  const amount = parseCount(count);
  // Both sides have 6 decimals: tUSD per option = ADA per option x price.
  const tusdPerOption =
    adaPerOption === null || tusdPerAda === null ? null : (adaPerOption * tusdPerAda) / 1_000_000n;
  const expiry = snapshot.now + expiryIn;

  let terms: WriteTerms | null = null;
  if (adaPerOption !== null && tusdPerOption !== null && amount !== null) {
    terms =
      kind === "CALL"
        ? {
            underlying: ADA,
            strike: tusd,
            underlyingPerOption: adaPerOption,
            strikePerOption: tusdPerOption,
            expiry,
            amount,
          }
        : {
            underlying: tusd,
            strike: ADA,
            underlyingPerOption: tusdPerOption,
            strikePerOption: adaPerOption,
            expiry,
            amount,
          };
  }

  const collateralTicker = kind === "CALL" ? "ADA" : "tUSD";
  const collateral = terms === null ? null : terms.amount * terms.underlyingPerOption;
  const fee = collateral === null ? null : feeOn(collateral, snapshot.params?.writeFeeBps ?? 0);
  const held = quantityOf(snapshot.balance, kind === "CALL" ? ADA : tusd);

  let why: string | null = null;
  if (snapshot.params?.paused) why = "The protocol is paused: no new vaults";
  else if (adaPerOption === null || adaPerOption <= 0n) why = "Enter the size of one option";
  else if (tusdPerOption === null || tusdPerOption <= 0n) why = "Enter the strike price";
  else if (amount === null) why = "Enter how many options to write";
  else if (collateral !== null && collateral > held) {
    why = `You hold ${fmt(held)} ${collateralTicker}; the collateral is ${fmt(collateral)}`;
  }

  return (
    <div className="split">
      <Card
        title="Write options"
        hint="You lock the full collateral and get the option tokens. Sell them for a premium; whatever is not exercised comes back to you after expiry."
      >
        <div className="segmented" role="tablist" aria-label="Kind of option">
          {(["CALL", "PUT"] as const).map((value) => (
            <button
              key={value}
              type="button"
              role="tab"
              aria-selected={kind === value}
              className={kind === value ? "active" : ""}
              onClick={() => setKind(value)}
            >
              {value === "CALL" ? "Covered call (lock ADA)" : "Cash-secured put (lock tUSD)"}
            </button>
          ))}
        </div>

        <div className="form-grid">
          <Field label="Size of one option" hint="ADA per option">
            <input
              className="input"
              inputMode="decimal"
              value={size}
              onChange={(event) => setSize(event.target.value)}
            />
          </Field>
          <Field label="Strike price" hint="tUSD per ADA">
            <input
              className="input"
              inputMode="decimal"
              value={price}
              onChange={(event) => setPrice(event.target.value)}
            />
          </Field>
          <Field label="Options to write">
            <input
              className="input"
              inputMode="numeric"
              value={count}
              onChange={(event) => setCount(event.target.value)}
            />
          </Field>
        </div>

        <Field label="Expiry" hint={dateTime(expiry)}>
          <div className="chips">
            {EXPIRIES.map((option) => (
              <button
                key={option.label}
                type="button"
                className={expiryIn === option.ms ? "chip active" : "chip"}
                onClick={() => setExpiryIn(option.ms)}
              >
                {option.label}
              </button>
            ))}
          </div>
        </Field>

        <div className="actions">
          <TxButton
            why={why}
            onClick={() => {
              if (terms === null) return;
              const written = terms;
              void run(`Write ${fmt(written.amount, 0)} ${kind.toLowerCase()}(s)`, async (s) => {
                const { built } = await s.moonrocks.vaults.write(written);
                return built;
              }).then((ok) => {
                if (ok) onWritten();
              });
            }}
          >
            Lock collateral and mint
          </TxButton>
          {why !== null && session.address !== null && <span className="muted small">{why}</span>}
        </div>
      </Card>

      <Card title="What this does">
        <div className="summary-kind">
          <Kind kind={kind} />
          <span>
            {kind === "CALL"
              ? "The holder may buy ADA from your vault at the strike."
              : "The holder may sell ADA to your vault at the strike."}
          </span>
        </div>
        <Row label="One option">
          {adaPerOption !== null && tusdPerOption !== null
            ? kind === "CALL"
              ? `buy ${fmt(adaPerOption)} ADA for ${fmt(tusdPerOption)} tUSD`
              : `sell ${fmt(adaPerOption)} ADA for ${fmt(tusdPerOption)} tUSD`
            : "—"}
        </Row>
        <Row label="Collateral locked">
          {collateral === null ? "—" : `${fmt(collateral)} ${collateralTicker}`}
        </Row>
        <Row label={`Write fee (${(snapshot.params?.writeFeeBps ?? 0) / 100}%)`}>
          {fee === null ? "—" : `${fmt(fee)} ${collateralTicker}`}
        </Row>
        <Row label="Vault deposit (refunded)">{`≥ ${fmt(MIN_DEPOSIT)} ADA`}</Row>
        <Row label="You receive">
          {amount === null ? "—" : `${fmt(amount, 0)} option tokens`}
        </Row>
        <p className="muted small">
          Fees paid in ada are rounded up to the smallest output the ledger allows (about 1 ADA).
          The vault sits at the option script under your stake key, so locked ada keeps earning
          your staking rewards.
        </p>
      </Card>
    </div>
  );
}
