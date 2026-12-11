import type { OptionTerms } from "moonrocks-off-chain";
import { type ReactNode, useState } from "react";

import { dateTime, describeSeries, duration, short } from "./format.js";
import { useStore } from "./store.js";

// Small pieces the views share.

export function Card({
  title,
  hint,
  children,
  aside,
}: {
  title?: ReactNode;
  hint?: ReactNode;
  children: ReactNode;
  aside?: ReactNode;
}) {
  return (
    <section className="card">
      {(title !== undefined || aside !== undefined) && (
        <header className="card-head">
          <div>
            {title !== undefined && <h2>{title}</h2>}
            {hint !== undefined && <p className="muted">{hint}</p>}
          </div>
          {aside}
        </header>
      )}
      {children}
    </section>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="empty">{children}</div>;
}

/** "CALL" / "PUT", coloured. */
export function Kind({ kind }: { kind: "CALL" | "PUT" }) {
  return <span className={`kind kind-${kind.toLowerCase()}`}>{kind}</span>;
}

/** A series' name, what one option does, and when it ends. */
export function SeriesName({ terms, compact = false }: { terms: OptionTerms; compact?: boolean }) {
  const { session } = useStore();
  if (session === null) return null;
  const view = describeSeries(terms, session.moonrocks.protocol.scripts);
  return (
    <div className="series-name">
      <div className="series-title">
        <Kind kind={view.kind} />
        <strong>{view.title}</strong>
      </div>
      {!compact && (
        <div className="muted small">
          1 option: {view.right} · series <code>{short(terms.series, 6, 4)}</code>
        </div>
      )}
    </div>
  );
}

/** When a series expires, against the chain's clock. */
export function Expiry({ at }: { at: number }) {
  const { snapshot } = useStore();
  const now = snapshot?.now ?? Date.now();
  const expired = now >= at;
  return (
    <span className={expired ? "expiry expired" : "expiry"} title={dateTime(at)}>
      {expired ? "Expired" : `Expires in ${duration(at - now)}`}
      <span className="muted small"> · {dateTime(at)}</span>
    </span>
  );
}

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: ReactNode;
  children: ReactNode;
}) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint !== undefined && <span className="muted small">{hint}</span>}
    </label>
  );
}

/**
 * A button that sends a transaction: off while another one is on its way,
 * while there is no wallet, or when the form says why not.
 */
export function TxButton({
  children,
  onClick,
  disabled = false,
  why,
  variant = "primary",
}: {
  children: ReactNode;
  onClick: () => void;
  disabled?: boolean;
  /** Why the action is not possible right now. */
  why?: string | null;
  variant?: "primary" | "ghost" | "danger";
}) {
  const { busy, session } = useStore();
  const noWallet = session === null || session.address === null;
  const reason = noWallet ? "Connect a wallet first" : (why ?? undefined);
  return (
    <button
      type="button"
      className={`btn btn-${variant}`}
      disabled={busy || noWallet || disabled || (why !== undefined && why !== null)}
      title={reason}
      onClick={onClick}
    >
      {children}
    </button>
  );
}

/** A hash or address, shortened, copied on click. */
export function Copyable({ value, head = 10, tail = 6 }: { value: string; head?: number; tail?: number }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      className="copyable"
      title={`${value}\nClick to copy`}
      onClick={() => {
        void navigator.clipboard?.writeText(value).then(() => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1200);
        });
      }}
    >
      <code>{short(value, head, tail)}</code>
      <span className="muted small">{copied ? "copied" : "copy"}</span>
    </button>
  );
}

export function Row({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <div className="row">
      <span className="muted">{label}</span>
      <span className="row-value">{children}</span>
    </div>
  );
}
