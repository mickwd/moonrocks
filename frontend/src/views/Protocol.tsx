import { MAX_FEE_BPS, type ProtocolParams, vaultAddress } from "moonrocks-off-chain";
import { useState } from "react";

import { explorer } from "../config.js";
import { dateTime, shortAddress } from "../format.js";
import type { Session } from "../session.js";
import { useStore } from "../store.js";
import { Card, Copyable, Empty, Row, TxButton } from "../ui.js";

// The protocol's parameters, where its scripts live, and (for whoever holds
// the governance key) the levers.

export function ProtocolView() {
  const { session, snapshot } = useStore();
  if (session === null || snapshot === null) return null;
  const { scripts } = session.moonrocks.protocol;
  const vaults = vaultAddress(scripts);
  const live = session.mode === "live";
  const link = (href: string, label: string) =>
    live ? (
      <a href={href} target="_blank" rel="noreferrer">
        {label}
      </a>
    ) : null;

  return (
    <div className="split">
      <div>
        <Card
          title="Parameters"
          hint="Held in a contracts-library Settings UTxO that every write and every fill reads as a reference input."
        >
          {snapshot.params === null ? (
            <Empty>The Settings UTxO was not found on this network.</Empty>
          ) : (
            <>
              <Row label="Status">
                <span className={snapshot.params.paused ? "pill pill-warn" : "pill pill-ok"}>
                  {snapshot.params.paused ? "Paused" : "Live"}
                </span>
              </Row>
              <Row label="Write fee (on collateral)">{snapshot.params.writeFeeBps / 100}%</Row>
              <Row label="Trade fee (on premium)">{snapshot.params.tradeFeeBps / 100}%</Row>
              <Row label="Fee cap, enforced on chain">{MAX_FEE_BPS / 100}%</Row>
              <Row label="Treasury">
                <Copyable value={snapshot.params.treasury} />
              </Row>
              {snapshot.pending !== null && (
                <Row label="Pending proposal">
                  {describeChange(snapshot.params, snapshot.pending.params)} · can be applied from{" "}
                  {dateTime(snapshot.pending.applyAfter)}
                </Row>
              )}
              <p className="muted small">
                A pause stops new vaults and new fills. It can never stop an exercise, a cancel, a
                retire or a reclaim: nobody can be locked in.
              </p>
            </>
          )}
        </Card>

        {session.governs && snapshot.params !== null && (
          <Governance session={session} params={snapshot.params} />
        )}
      </div>

      <Card title="On chain" hint="Everything below follows from the Settings instance the scripts are bound to.">
        <Row label="Option policy id (vault NFTs and option tokens)">
          <Copyable value={scripts.optionPolicyId} /> {link(explorer.policy(scripts.optionPolicyId), "explorer")}
        </Row>
        <Row label="Vault script address">
          <Copyable value={vaults} /> {link(explorer.address(vaults), "explorer")}
        </Row>
        <Row label="Market script address">
          <Copyable value={scripts.marketAddress} /> {link(explorer.address(scripts.marketAddress), "explorer")}
        </Row>
        <Row label="Settings address">
          <Copyable value={session.settings.ref.address} />{" "}
          {link(explorer.address(session.settings.ref.address), "explorer")}
        </Row>
        <Row label="Settings policy id">
          <Copyable value={session.settings.ref.policyId} />
        </Row>
        <Row label="Demo token policy id (tUSD faucet)">
          <Copyable value={scripts.demoPolicyId} />
        </Row>
        <Row label="Governance key">
          <Copyable value={session.deployment.authKeyHash} />
        </Row>
        <Row label="Minimum delay to apply a change">{session.deployment.applyDelay / 1000}s</Row>
        <p className="muted small">
          Vaults sit at the vault script under each writer's own stake key, so their address differs
          per writer: <code>{shortAddress(vaults)}</code> is the one with no stake
          part.
        </p>
      </Card>
    </div>
  );
}

function describeChange(current: ProtocolParams, next: ProtocolParams): string {
  const changes: string[] = [];
  if (next.paused !== current.paused) changes.push(next.paused ? "pause" : "unpause");
  if (next.writeFeeBps !== current.writeFeeBps) changes.push(`write fee ${next.writeFeeBps / 100}%`);
  if (next.tradeFeeBps !== current.tradeFeeBps) changes.push(`trade fee ${next.tradeFeeBps / 100}%`);
  if (next.treasury !== current.treasury) changes.push("new treasury");
  return changes.length === 0 ? "no change" : changes.join(", ");
}

function Governance({ session, params }: { session: Session; params: ProtocolParams }) {
  const { act, run, sandbox, snapshot, busy } = useStore();
  const [writeFee, setWriteFee] = useState(String(params.writeFeeBps / 100));
  const [tradeFee, setTradeFee] = useState(String(params.tradeFeeBps / 100));
  const pending = snapshot?.pending ?? null;

  const bps = (text: string): number | null => {
    const value = Number(text);
    return Number.isFinite(value) && value >= 0 ? Math.round(value * 100) : null;
  };
  const nextWrite = bps(writeFee);
  const nextTrade = bps(tradeFee);
  const feesWhy =
    nextWrite === null || nextTrade === null
      ? "Enter both fees, in percent"
      : nextWrite > MAX_FEE_BPS || nextTrade > MAX_FEE_BPS
        ? `The validators cap fees at ${MAX_FEE_BPS / 100}%`
        : null;

  // In the sandbox the governance key is yours and time is yours to move:
  // propose, let the proposal's window close, apply. One click.
  const change = (label: string, next: Partial<ProtocolParams>) => {
    if (sandbox !== null && session.mode === "sandbox") {
      void act(label, async () => {
        const proposal = await sandbox.admin.propose(next);
        await proposal.built.sign();
        await proposal.built.submit();
        sandbox.chain.advance(Math.max(0, proposal.applyAfter - sandbox.chain.now) + 1000);
        const apply = await sandbox.admin.apply();
        await apply.sign();
        await apply.submit();
      });
    } else {
      void run(`Propose: ${label}`, async (s) => (await s.settings.propose(next, { ttlMs: 60_000 })).built);
    }
  };

  return (
    <Card
      title="Governance"
      hint={
        session.mode === "sandbox"
          ? "In the sandbox you also hold the governance key. A change is a proposal, then an apply; here both happen in one click."
          : "Your wallet holds the governance key. A change is proposed first and applied once its window has closed."
      }
    >
      <div className="actions">
        <TxButton
          variant={params.paused ? "primary" : "danger"}
          disabled={pending !== null}
          onClick={() => change(params.paused ? "Unpause" : "Pause", { paused: !params.paused })}
        >
          {params.paused ? "Unpause the protocol" : "Pause the protocol"}
        </TxButton>
      </div>
      <div className="inline-form">
        <span className="muted small">Write fee %</span>
        <input
          className="input input-short"
          inputMode="decimal"
          aria-label="Write fee in percent"
          value={writeFee}
          onChange={(event) => setWriteFee(event.target.value)}
        />
        <span className="muted small">Trade fee %</span>
        <input
          className="input input-short"
          inputMode="decimal"
          aria-label="Trade fee in percent"
          value={tradeFee}
          onChange={(event) => setTradeFee(event.target.value)}
        />
        <TxButton
          variant="ghost"
          why={feesWhy}
          disabled={pending !== null}
          onClick={() => {
            if (nextWrite === null || nextTrade === null) return;
            change("Set fees", { writeFeeBps: nextWrite, tradeFeeBps: nextTrade });
          }}
        >
          Set fees
        </TxButton>
      </div>
      {pending !== null && session.mode === "live" && (
        <div className="actions">
          <TxButton
            disabled={busy || (snapshot?.now ?? 0) < pending.applyAfter}
            onClick={() => void run("Apply the pending change", (s) => s.settings.apply())}
          >
            Apply the pending change
          </TxButton>
          <span className="muted small">Possible from {dateTime(pending.applyAfter)}.</span>
        </div>
      )}
    </Card>
  );
}
