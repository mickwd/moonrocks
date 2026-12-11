import { ADA, quantityOf } from "moonrocks-off-chain";
import { useEffect, useRef, useState } from "react";

import { explorer, FAUCET_URL, NETWORK } from "./config.js";
import { dateTime, errorMessage, fmt, shortAddress } from "./format.js";
import { type ExtensionInfo, forgetBurner, hasBurner, listExtensions, providerName } from "./session.js";
import { type Activity, useStore } from "./store.js";
import { Copyable } from "./ui.js";
import { MarketView } from "./views/Market.js";
import { PortfolioView } from "./views/Portfolio.js";
import { ProtocolView } from "./views/Protocol.js";
import { WriteView } from "./views/Write.js";

const TABS = ["Market", "Write", "Portfolio", "Protocol"] as const;
type Tab = (typeof TABS)[number];

const HOUR = 3_600_000;

export function App() {
  const store = useStore();
  const [tab, setTab] = useState<Tab>("Market");
  const { session, snapshot, mode } = store;

  return (
    <div className="app">
      <header className="top">
        <div className="brand">
          <span className="moon" aria-hidden="true" />
          <div>
            <h1>Moonrocks</h1>
            <span className="muted small">Fully collateralized options on Cardano</span>
          </div>
        </div>
        <div className="top-right">
          <div className="segmented" role="tablist" aria-label="Chain">
            <button
              type="button"
              role="tab"
              aria-selected={mode === "live"}
              className={mode === "live" ? "active" : ""}
              disabled={!store.liveAvailable}
              title={
                store.liveAvailable
                  ? `The ${NETWORK} testnet, through ${providerName}`
                  : `Not deployed on ${NETWORK} yet`
              }
              onClick={() => store.setMode("live")}
            >
              {NETWORK}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === "sandbox"}
              className={mode === "sandbox" ? "active" : ""}
              title="A chain in memory, in this tab, running the real validators"
              onClick={() => store.setMode("sandbox")}
            >
              sandbox
            </button>
          </div>
          {mode === "live" ? <WalletMenu /> : <ActorMenu />}
        </div>
      </header>

      {mode === "sandbox" && store.sandbox !== null && snapshot !== null && (
        <div className="banner">
          <span>
            <strong>Sandbox.</strong> An in-memory chain in this tab: the same validators, run by the
            same library, no wallet and no funds needed. It resets when you reload.
          </span>
          <span className="banner-controls">
            <span className="muted small">Chain time {dateTime(snapshot.now)}</span>
            <button type="button" className="chip" onClick={() => store.skip(HOUR)}>
              +1 hour
            </button>
            <button type="button" className="chip" onClick={() => store.skip(24 * HOUR)}>
              +1 day
            </button>
            <button type="button" className="chip" onClick={() => store.skip(7 * 24 * HOUR)}>
              +7 days
            </button>
          </span>
        </div>
      )}

      {snapshot?.params?.paused === true && (
        <div className="banner banner-warn">
          <span>
            <strong>The protocol is paused.</strong> No new vaults and no fills for now. Exercising,
            cancelling, retiring and reclaiming work as always.
          </span>
        </div>
      )}

      <nav className="tabs" aria-label="Sections">
        {TABS.map((name) => (
          <button
            key={name}
            type="button"
            className={tab === name ? "tab active" : "tab"}
            onClick={() => setTab(name)}
          >
            {name}
          </button>
        ))}
        <span className="tabs-spacer" />
        {session !== null && (
          <button type="button" className="chip" disabled={store.loading} onClick={() => void store.refresh()}>
            {store.loading ? "Refreshing…" : "Refresh"}
          </button>
        )}
      </nav>

      <main>
        {store.booting !== null ? (
          <div className="state">
            <span className="spinner" aria-hidden="true" />
            <p>{store.booting}…</p>
            {mode === "sandbox" && (
              <p className="muted small">
                Each step is a real transaction, built and checked by the validators in your browser.
              </p>
            )}
          </div>
        ) : store.bootError !== null ? (
          <div className="state state-error">
            <p>{store.bootError}</p>
          </div>
        ) : session === null ? (
          <div className="state">
            <p>
              Moonrocks is not deployed on {NETWORK} in this build. Try the sandbox: it runs the
              whole protocol in your browser.
            </p>
            <button type="button" className="btn btn-primary" onClick={() => store.setMode("sandbox")}>
              Open the sandbox
            </button>
          </div>
        ) : snapshot === null ? (
          store.loadError !== null ? (
            <div className="state state-error">
              <p>Could not read the chain: {store.loadError}</p>
              <button type="button" className="btn btn-ghost" onClick={() => void store.refresh()}>
                Try again
              </button>
            </div>
          ) : (
            <div className="state">
              <span className="spinner" aria-hidden="true" />
              <p>Reading the chain…</p>
            </div>
          )
        ) : (
          <>
            {store.loadError !== null && (
              <div className="banner banner-warn">
                <span>Could not refresh: {store.loadError}</span>
              </div>
            )}
            {tab === "Market" && <MarketView />}
            {tab === "Write" && <WriteView onWritten={() => setTab("Portfolio")} />}
            {tab === "Portfolio" && <PortfolioView />}
            {tab === "Protocol" && <ProtocolView />}
          </>
        )}
      </main>

      <ActivityLog />

      <footer className="foot muted small">
        <span>
          Oracle-free, physically settled options. Governed through a contracts-library Settings
          instance.
        </span>
        <a href="https://github.com/mickwd/moonrocks" target="_blank" rel="noreferrer">
          Source
        </a>
      </footer>
    </div>
  );
}

/** Closes a popover when a click lands outside of it. */
function useDismiss(open: boolean, close: () => void) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onClick = (event: MouseEvent) => {
      if (ref.current !== null && !ref.current.contains(event.target as Node)) close();
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, [open, close]);
  return ref;
}

function WalletMenu() {
  const { session, snapshot, connectWallet, disconnect, liveAvailable } = useStore();
  const [open, setOpen] = useState(false);
  const [extensions, setExtensions] = useState<ExtensionInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const ref = useDismiss(open, () => setOpen(false));

  // Extensions inject themselves a moment after the page loads.
  useEffect(() => {
    if (open) setExtensions(listExtensions());
  }, [open]);

  if (!liveAvailable) return null;
  const connected = session !== null && session.address !== null;

  const choose = (choice: Parameters<typeof connectWallet>[0]) => {
    setError(null);
    setConnecting(true);
    connectWallet(choice)
      .then(() => setOpen(false))
      .catch((reason: unknown) => setError(errorMessage(reason)))
      .finally(() => setConnecting(false));
  };

  return (
    <div className="menu" ref={ref}>
      <button type="button" className="btn btn-primary" onClick={() => setOpen(!open)}>
        {connected && session.address !== null
          ? `${fmt(quantityOf(snapshot?.balance ?? {}, ADA), 6, 2)} ADA · ${shortAddress(session.address)}`
          : "Connect wallet"}
      </button>
      {open && (
        <div className="popover">
          {connected && session.address !== null ? (
            <>
              <div className="muted small">{session.walletName}</div>
              <Copyable value={session.address} head={16} tail={8} />
              {NETWORK !== "mainnet" && (
                <a href={FAUCET_URL} target="_blank" rel="noreferrer">
                  Get test ada from the faucet
                </a>
              )}
              <a href={explorer.address(session.address)} target="_blank" rel="noreferrer">
                View on the explorer
              </a>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  disconnect();
                  setOpen(false);
                }}
              >
                Disconnect
              </button>
            </>
          ) : (
            <>
              <div className="muted small">Wallet extensions (CIP-30)</div>
              {extensions.length === 0 && (
                <div className="muted small">None found in this browser.</div>
              )}
              {extensions.map((extension) => (
                <button
                  key={extension.id}
                  type="button"
                  className="btn btn-ghost wallet-option"
                  disabled={connecting}
                  onClick={() => choose({ kind: "extension", id: extension.id })}
                >
                  <img src={extension.icon} alt="" width={18} height={18} />
                  {extension.name}
                </button>
              ))}
              {NETWORK !== "mainnet" && (
                <>
                  <div className="muted small">No extension?</div>
                  <button
                    type="button"
                    className="btn btn-ghost wallet-option"
                    disabled={connecting}
                    onClick={() => choose({ kind: "burner" })}
                  >
                    {hasBurner() ? "Open the demo wallet" : "Create a demo wallet"}
                  </button>
                  <div className="muted small">
                    A throwaway {NETWORK} wallet kept in this browser. Test funds only.
                    {hasBurner() && (
                      <>
                        {" "}
                        <button
                          type="button"
                          className="link"
                          onClick={() => {
                            forgetBurner();
                            setOpen(false);
                          }}
                        >
                          Forget it
                        </button>
                      </>
                    )}
                  </div>
                </>
              )}
              {error !== null && <div className="error small">{error}</div>}
            </>
          )}
        </div>
      )}
    </div>
  );
}

function ActorMenu() {
  const { sandbox, actorIndex, setActor, snapshot, busy } = useStore();
  if (sandbox === null) return null;
  return (
    <label className="actor">
      <span className="muted small">Acting as</span>
      <select
        className="input"
        value={actorIndex}
        disabled={busy}
        onChange={(event) => setActor(Number(event.target.value))}
      >
        {sandbox.actors.map((actor, index) => (
          <option key={actor.name} value={index}>
            {actor.name} ({actor.role})
          </option>
        ))}
      </select>
      {snapshot !== null && (
        <span className="small">{fmt(quantityOf(snapshot.balance, ADA), 6, 2)} ADA</span>
      )}
    </label>
  );
}

const STATUS: Record<Activity["status"], string> = {
  building: "Building and running the scripts",
  signing: "Waiting for the signature",
  submitting: "Submitting",
  confirming: "Waiting for a block",
  done: "Done",
  failed: "Failed",
};

function ActivityLog() {
  const { activities, mode, dismiss } = useStore();
  if (activities.length === 0) return null;
  return (
    <aside className="activity" aria-live="polite">
      {activities.slice(0, 4).map((activity) => (
        <div key={activity.id} className={`activity-item activity-${activity.status}`}>
          <div className="activity-head">
            <strong>{activity.label}</strong>
            <span className="small">
              {STATUS[activity.status]}
              {(activity.status === "done" || activity.status === "failed") && (
                <button
                  type="button"
                  className="link dismiss"
                  aria-label="Dismiss"
                  onClick={() => dismiss(activity.id)}
                >
                  ×
                </button>
              )}
            </span>
          </div>
          {activity.error !== undefined && <div className="error small">{activity.error}</div>}
          {activity.txHash !== undefined && activity.error === undefined && (
            <div className="muted small">
              {mode === "live" ? (
                <a href={explorer.tx(activity.txHash)} target="_blank" rel="noreferrer">
                  tx {activity.txHash.slice(0, 10)}…
                </a>
              ) : (
                <>tx {activity.txHash.slice(0, 10)}…</>
              )}
              {activity.fee !== undefined && <> · fee {fmt(activity.fee)} ADA</>}
              {activity.steps !== undefined && activity.steps > 0n && (
                <>
                  {" "}
                  · {(Number(activity.steps) / 1e6).toFixed(0)}M steps, {(Number(activity.memory ?? 0n) / 1e3).toFixed(0)}k mem
                </>
              )}
            </div>
          )}
        </div>
      ))}
    </aside>
  );
}
