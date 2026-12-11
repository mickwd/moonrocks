import type { BuiltTx } from "@meshsdk/core";
import {
  type Order,
  type ProtocolParams,
  type Series,
  type SettingsState,
  type Value,
  waitForTx,
} from "moonrocks-off-chain";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { liveDeployment } from "./config.js";
import { errorMessage } from "./format.js";
import {
  bootSandbox,
  liveSession,
  type Mode,
  type Sandbox,
  sandboxSession,
  type Session,
  type WalletChoice,
} from "./session.js";

// Everything the views share: the session, a snapshot of the chain as that
// session sees it, and the one way a transaction is built, signed and sent.

/** The chain as of the last refresh. */
export type Snapshot = {
  /** The chain's "now" (POSIX ms): what expiries are measured against. */
  now: number;
  /** Null when the Settings UTxO was not found. */
  params: ProtocolParams | null;
  pending: SettingsState["pending"];
  series: Series[];
  orders: Order[];
  /** What the connected wallet holds, by unit. */
  balance: Value;
};

export type Activity = {
  id: number;
  label: string;
  status: "building" | "signing" | "submitting" | "confirming" | "done" | "failed";
  txHash?: string;
  fee?: bigint;
  /** CPU steps and memory units the scripts used, summed. */
  steps?: bigint;
  memory?: bigint;
  error?: string;
};

type Store = {
  mode: Mode;
  setMode(mode: Mode): void;
  /** Whether the live network has a deployment to talk to. */
  liveAvailable: boolean;
  session: Session | null;
  /** What is being set up, while it is. */
  booting: string | null;
  bootError: string | null;
  snapshot: Snapshot | null;
  loading: boolean;
  loadError: string | null;
  refresh(): Promise<void>;
  activities: Activity[];
  dismiss(id: number): void;
  /** A transaction is on its way: hold further ones. */
  busy: boolean;
  /**
   * Build, sign, submit and wait for a transaction, tracking it in the
   * activity log. Resolves to whether it made it.
   */
  run(label: string, build: (session: Session) => Promise<BuiltTx>): Promise<boolean>;
  /**
   * Several steps as one tracked action (the sandbox's one-click governance).
   * `work` sends its own transactions.
   */
  act(label: string, work: (session: Session) => Promise<void>): Promise<boolean>;
  connectWallet(choice: WalletChoice): Promise<void>;
  disconnect(): void;
  sandbox: Sandbox | null;
  actorIndex: number;
  setActor(index: number): void;
  /** Sandbox only: let time pass. */
  skip(ms: number): void;
};

const Context = createContext<Store | null>(null);

export function useStore(): Store {
  const store = useContext(Context);
  if (store === null) throw new Error("useStore outside of StoreProvider");
  return store;
}

const MODE_KEY = "moonrocks.mode";

function initialMode(liveAvailable: boolean): Mode {
  if (!liveAvailable) return "sandbox";
  if (window.location.hash === "#sandbox") return "sandbox";
  return localStorage.getItem(MODE_KEY) === "sandbox" ? "sandbox" : "live";
}

function sumValues(values: readonly Readonly<Record<string, bigint>>[]): Value {
  const total: Value = { lovelace: 0n };
  for (const value of values) {
    for (const [unit, quantity] of Object.entries(value)) {
      total[unit] = (total[unit] ?? 0n) + quantity;
    }
  }
  return total;
}

async function takeSnapshot(session: Session): Promise<Snapshot> {
  const { protocol, vaults, market } = session.moonrocks;
  const [now, settings, series, orders, payer] = await Promise.all([
    protocol.now(),
    session.settings.read().catch(() => null),
    vaults.list(),
    market.list(),
    session.address === null ? null : protocol.payer(),
  ]);
  return {
    now,
    params: settings?.params ?? null,
    pending: settings?.pending ?? null,
    series,
    orders,
    balance: payer === null ? { lovelace: 0n } : sumValues(payer.utxos.map((utxo) => utxo.value)),
  };
}

export function StoreProvider({ children }: { children: ReactNode }) {
  const liveAvailable = useMemo(() => liveDeployment() !== undefined, []);
  const [mode, setModeState] = useState<Mode>(() => initialMode(liveAvailable));
  const [live, setLive] = useState<Session | null>(null);
  const [sandbox, setSandbox] = useState<Sandbox | null>(null);
  const [actorIndex, setActorIndex] = useState(0);
  const [booting, setBooting] = useState<string | null>(null);
  const [bootError, setBootError] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [activities, setActivities] = useState<Activity[]>([]);
  const [busy, setBusy] = useState(false);
  const nextId = useRef(1);
  const sandboxBoot = useRef<Promise<Sandbox> | null>(null);

  const session = useMemo<Session | null>(() => {
    if (mode === "sandbox") return sandbox === null ? null : sandboxSession(sandbox, actorIndex);
    return live;
  }, [mode, live, sandbox, actorIndex]);

  // The session a refresh was started for; a late answer for another is dropped.
  const current = useRef<Session | null>(null);
  current.current = session;

  const setMode = useCallback((next: Mode) => {
    localStorage.setItem(MODE_KEY, next);
    setModeState(next);
  }, []);

  // Set up whichever chain the mode needs, once.
  useEffect(() => {
    let cancelled = false;
    setBootError(null);
    if (mode === "sandbox") {
      if (sandbox !== null) return;
      setBooting("Starting an in-memory chain");
      sandboxBoot.current ??= bootSandbox((step) => {
        if (!cancelled) setBooting(step);
      });
      sandboxBoot.current
        .then((world) => {
          setSandbox(world);
          if (!cancelled) setBooting(null);
        })
        .catch((error: unknown) => {
          sandboxBoot.current = null;
          if (!cancelled) {
            setBootError(errorMessage(error));
            setBooting(null);
          }
        });
    } else if (live === null && liveAvailable) {
      setBooting("Connecting");
      liveSession()
        .then((read) => {
          if (!cancelled) {
            setLive(read);
            setBooting(null);
          }
        })
        .catch((error: unknown) => {
          if (!cancelled) {
            setBootError(errorMessage(error));
            setBooting(null);
          }
        });
    } else {
      setBooting(null);
    }
    return () => {
      cancelled = true;
    };
  }, [mode, sandbox, live, liveAvailable]);

  const refresh = useCallback(async () => {
    const target = current.current;
    if (target === null) return;
    setLoading(true);
    try {
      const next = await takeSnapshot(target);
      if (current.current === target) {
        setSnapshot(next);
        setLoadError(null);
      }
    } catch (error) {
      if (current.current === target) setLoadError(errorMessage(error));
    } finally {
      if (current.current === target) setLoading(false);
    }
  }, []);

  // A new session starts from a clean slate; a public chain is polled.
  useEffect(() => {
    setSnapshot(null);
    setLoadError(null);
    if (session === null) return;
    void refresh();
    if (session.mode !== "live") return;
    const timer = window.setInterval(() => void refresh(), 30_000);
    return () => window.clearInterval(timer);
  }, [session, refresh]);

  const track = useCallback((id: number, change: Partial<Activity>) => {
    setActivities((list) => list.map((item) => (item.id === id ? { ...item, ...change } : item)));
  }, []);

  const dismiss = useCallback((id: number) => {
    setActivities((list) => list.filter((item) => item.id !== id));
  }, []);

  /** A finished action leaves the log by itself; a failed one stays until dismissed. */
  const finish = useCallback(
    (id: number) => {
      track(id, { status: "done" });
      window.setTimeout(() => dismiss(id), 12_000);
    },
    [track, dismiss],
  );

  const begin = useCallback((label: string): number => {
    const id = nextId.current++;
    setActivities((list) => [{ id, label, status: "building" as const }, ...list].slice(0, 8));
    return id;
  }, []);

  const run = useCallback<Store["run"]>(
    async (label, build) => {
      const target = current.current;
      if (target === null) return false;
      const id = begin(label);
      setBusy(true);
      try {
        const built = await build(target);
        let steps = 0n;
        let memory = 0n;
        for (const redeemer of built.redeemers) {
          steps += BigInt(redeemer.exUnits.steps);
          memory += BigInt(redeemer.exUnits.mem);
        }
        track(id, { status: "signing", txHash: built.txHash, fee: built.fee, steps, memory });
        await built.sign();
        track(id, { status: "submitting" });
        await built.submit();
        if (target.mode === "live") {
          track(id, { status: "confirming" });
          await waitForTx(target.provider, built.txHash, target.address ?? undefined);
        }
        finish(id);
        return true;
      } catch (error) {
        console.error(error);
        track(id, { status: "failed", error: errorMessage(error) });
        return false;
      } finally {
        setBusy(false);
        void refresh();
      }
    },
    [begin, track, finish, refresh],
  );

  const act = useCallback<Store["act"]>(
    async (label, work) => {
      const target = current.current;
      if (target === null) return false;
      const id = begin(label);
      setBusy(true);
      try {
        await work(target);
        finish(id);
        return true;
      } catch (error) {
        console.error(error);
        track(id, { status: "failed", error: errorMessage(error) });
        return false;
      } finally {
        setBusy(false);
        void refresh();
      }
    },
    [begin, track, finish, refresh],
  );

  const connectWallet = useCallback(async (choice: WalletChoice) => {
    const connected = await liveSession(choice);
    if (connected !== null) setLive(connected);
  }, []);

  const disconnect = useCallback(() => {
    setLive(null);
  }, []);

  const skip = useCallback(
    (ms: number) => {
      if (sandbox === null) return;
      sandbox.chain.advance(ms);
      void refresh();
    },
    [sandbox, refresh],
  );

  const store: Store = {
    mode,
    setMode,
    liveAvailable,
    session,
    booting,
    bootError,
    snapshot,
    loading,
    loadError,
    refresh,
    activities,
    dismiss,
    busy,
    run,
    act,
    connectWallet,
    disconnect,
    sandbox,
    actorIndex,
    setActor: setActorIndex,
    skip,
  };
  return <Context.Provider value={store}>{children}</Context.Provider>;
}
