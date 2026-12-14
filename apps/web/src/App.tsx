import { useCallback, useEffect, useState } from 'react';

type AgentRole = 'primary' | 'ops';

interface AgentPolicy {
  perTxLimit: string;
  windowLimit: string;
  windowSeconds: number;
  expiresAt: number;
  allowedMerchants: string[];
  allowAnyMerchant: boolean;
  allowedAssets: string[];
  active: boolean;
  label: string;
}

interface AgentBudget {
  active: boolean;
  expired: boolean;
  perTxLimit: string;
  windowLimit: string;
  windowSpent: string;
  windowRemaining: string;
  windowResetsAt: number;
  txCount: number;
  lifetimeSpent: string;
}

interface AgentEntry {
  publicKey: string;
  policy: AgentPolicy;
  budget: AgentBudget;
}

interface VaultState {
  network: string;
  explorerBase: string;
  contractId: string;
  wasmHash: string;
  xlmSacId: string;
  activeAgentRole: AgentRole;
  accounts: {
    owner: string;
    agent: string;
    agent2: string | null;
    merchant: string;
    rogue: string;
  };
  summary: {
    owner: string;
    paused: boolean;
    totalPayments: number;
  };
  policy: AgentPolicy;
  budget: AgentBudget;
  agents: {
    primary: AgentEntry;
    ops?: AgentEntry;
  };
  balances: {
    vaultStroops: string;
    vaultXlm: string;
    totalVolumeStroops: string;
    totalVolumeXlm: string;
    merchantStroops: string;
    merchantXlm: string;
    rogueStroops: string;
    rogueXlm: string;
  };
}

interface X402Trace {
  agentRole?: AgentRole;
  settled: boolean;
  url: string;
  httpChallengeStatus: number;
  challenge: {
    x402Version: number;
    resource: { url: string; description: string; mimeType: string };
    accepts: Array<{
      scheme: string;
      network: string;
      asset: string;
      amount: string;
      payTo: string;
      extra?: { resourceTag?: string };
    }>;
  };
  settlement?: {
    txHash: string;
    ledger: number;
    explorerUrl: string;
    paymentIdHex: string;
    budgetAfter: {
      windowSpent: string;
      windowRemaining: string;
      windowLimit: string;
      perTxLimit: string;
      txCount: number;
      lifetimeSpent: string;
    };
  };
  rejection?: {
    code: number;
    errorName: string;
    detail: string;
  };
  httpFinalStatus?: number;
  paymentResponse?: unknown;
  data?: unknown;
}

interface MissionReport {
  agentRole: AgentRole;
  agentPublicKey: string;
  missionStatus: 'COMPLETED_SAFELY' | 'HALTED_BY_POLICY';
  injectedPrompt: string | null;
  totalLegitXlm: string;
  totalBlockedXlm: string;
  steps: Array<{
    step: number;
    title: string;
    intent: string;
    settled: boolean;
    amountXlm: string;
    txHash?: string;
    explorerUrl?: string;
    errorCode?: number;
    errorName?: string;
    detail: string;
  }>;
}

interface VaultEvent {
  id: string;
  ledger: number;
  timestamp: string;
  txHash: string;
  eventType: string;
  topics: unknown[];
  data: Record<string, unknown>;
  explorerUrl: string;
}

declare global {
  interface Window {
    freighterApi?: {
      isConnected?: () => Promise<{ isConnected: boolean } | boolean>;
      requestAccess?: () => Promise<{ address?: string; error?: string }>;
      getAddress?: () => Promise<{ address?: string }>;
    };
  }
}

const SDK_SNIPPET = `import { AgentGuardClient, executeX402Fetch } from '@agentguard/sdk';

const vault = new AgentGuardClient({
  rpcUrl: 'https://soroban-testnet.stellar.org',
  contractId: 'CCREPM2AGIH4OQJQS2P2NGKPFR6HHR2ML7ILKLHAXJOA6U5EUTFQ4DB3',
});

const result = await executeX402Fetch({
  url: 'https://api.merchant.xyz/x402/market-brief',
  vaultClient: vault,
  agentSecret: process.env.AGENT_SECRET_KEY!,
});`;

function formatXlm(stroopsStr: string): string {
  const num = Number(stroopsStr) / 10_000_000;
  return Number.isFinite(num) ? num.toFixed(2) : '0.00';
}

function shortAddr(addr: string): string {
  if (addr.length <= 14) return addr;
  return `${addr.slice(0, 6)}...${addr.slice(-6)}`;
}

export default function App() {
  const [state, setState] = useState<VaultState | null>(null);
  const [agentRole, setAgentRole] = useState<AgentRole>('primary');
  const [events, setEvents] = useState<VaultEvent[]>([]);
  const [trace, setTrace] = useState<X402Trace | null>(null);
  const [mission, setMission] = useState<MissionReport | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ text: string; txUrl?: string; isError?: boolean } | null>(
    null,
  );
  const [walletAddr, setWalletAddr] = useState<string | null>(null);
  const [copiedSnippet, setCopiedSnippet] = useState(false);

  // Editable policy inputs synced per selected agent
  const [perTxInput, setPerTxInput] = useState('2');
  const [windowInput, setWindowInput] = useState('5');
  const [hoursInput, setHoursInput] = useState('24');
  const [allowAnyMerchant, setAllowAnyMerchant] = useState(false);

  // CAP-0084 MuxedAddress withdraw inputs
  const [withdrawXlm, setWithdrawXlm] = useState('1');
  const [withdrawMuxId, setWithdrawMuxId] = useState('9001');
  const [lastMuxed, setLastMuxed] = useState<{ addr: string; txUrl: string } | null>(null);

  const syncFormFromAgent = useCallback((policy: AgentPolicy) => {
    setPerTxInput(String(Number(policy.perTxLimit) / 10_000_000));
    setWindowInput(String(Number(policy.windowLimit) / 10_000_000));
    setHoursInput(String(Math.max(1, Math.round(policy.windowSeconds / 3600))));
    setAllowAnyMerchant(policy.allowAnyMerchant);
  }, []);

  const loadAll = useCallback(
    async (role: AgentRole, syncForm = false) => {
      const [stateRes, eventsRes] = await Promise.all([
        fetch(`/api/state?agent=${role}`),
        fetch('/api/events?limit=20'),
      ]);
      if (!stateRes.ok) {
        throw new Error(`Failed to fetch /api/state (${stateRes.status})`);
      }
      const nextState = (await stateRes.json()) as VaultState;
      setState(nextState);

      if (syncForm) {
        const entry = role === 'ops' && nextState.agents.ops ? nextState.agents.ops : nextState.agents.primary;
        syncFormFromAgent(entry.policy);
      }

      if (eventsRes.ok) {
        const evData = (await eventsRes.json()) as { events: VaultEvent[] };
        setEvents(evData.events);
      }
    },
    [syncFormFromAgent],
  );

  useEffect(() => {
    loadAll(agentRole, true).catch((err) => {
      setNotice({
        text: err instanceof Error ? err.message : 'Unable to connect to AgentGuard server.',
        isError: true,
      });
    });
  }, [agentRole, loadAll]);

  async function handleConnectWallet() {
    setNotice(null);
    const api = window.freighterApi;
    if (!api) {
      setNotice({
        text: 'Varial / Freighter extension not detected — Instant Testnet Keypair Demo mode is active (no wallet required).',
      });
      return;
    }
    try {
      const access = api.requestAccess ? await api.requestAccess() : await api.getAddress?.();
      if (access && 'address' in access && access.address) {
        setWalletAddr(access.address);
        setNotice({ text: `Connected browser wallet ${shortAddr(access.address)}` });
      } else {
        setNotice({
          text: 'Browser wallet locked or access declined — continuing in Instant Testnet Keypair mode.',
        });
      }
    } catch (err) {
      setNotice({
        text: err instanceof Error ? err.message : 'Wallet connection canceled.',
        isError: true,
      });
    }
  }

  async function runMission() {
    setBusyAction('mission');
    setNotice(null);
    try {
      const res = await fetch('/api/mission/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentRole }),
      });
      const json = (await res.json()) as MissionReport & { error?: string };
      if (!res.ok) throw new Error(json.error ?? `Mission failed (${res.status})`);
      setMission(json);
      await loadAll(agentRole, false);
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), isError: true });
    } finally {
      setBusyAction(null);
    }
  }

  async function runScenario(
    scenario: 'market-brief' | 'onchain-alpha' | 'over-limit' | 'rogue-merchant',
  ) {
    setBusyAction(`scenario:${scenario}`);
    setNotice(null);
    try {
      const res = await fetch('/api/x402/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scenario, agentRole }),
      });
      const json = (await res.json()) as X402Trace & { error?: string };
      if (!res.ok) {
        throw new Error(json.error ?? `Request failed (${res.status})`);
      }
      setTrace(json);
      await loadAll(agentRole, false);
    } catch (err) {
      setNotice({
        text: err instanceof Error ? err.message : String(err),
        isError: true,
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSavePolicy(e: React.FormEvent) {
    e.preventDefault();
    if (!state) return;
    setBusyAction('policy');
    setNotice(null);
    try {
      const res = await fetch('/api/policy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          agentRole,
          perTxLimitXlm: perTxInput,
          windowLimitXlm: windowInput,
          windowHours: Number(hoursInput),
          allowAnyMerchant,
          active: activeEntry?.policy.active ?? true,
        }),
      });
      const json = (await res.json()) as {
        explorerUrl?: string;
        error?: string;
      };
      if (!res.ok) {
        throw new Error(json.error ?? 'Failed to save policy');
      }
      setNotice({
        text: `Updated ${activeEntry?.policy.label ?? agentRole} policy on Stellar Testnet.`,
        txUrl: json.explorerUrl,
      });
      await loadAll(agentRole, true);
    } catch (err) {
      setNotice({
        text: err instanceof Error ? err.message : String(err),
        isError: true,
      });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleWithdrawMuxed(e: React.FormEvent) {
    e.preventDefault();
    setBusyAction('withdraw');
    setNotice(null);
    try {
      const res = await fetch('/api/withdraw', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amountXlm: withdrawXlm, muxedId: withdrawMuxId }),
      });
      const json = (await res.json()) as {
        explorerUrl?: string;
        muxedAddress?: string;
        withdrawnXlm?: string;
        error?: string;
      };
      if (!res.ok) throw new Error(json.error ?? 'Muxed withdrawal failed');
      if (json.muxedAddress && json.explorerUrl) {
        setLastMuxed({ addr: json.muxedAddress, txUrl: json.explorerUrl });
      }
      setNotice({
        text: `Withdrew ${json.withdrawnXlm} XLM to CAP-0084 MuxedAddress (ID ${withdrawMuxId}).`,
        txUrl: json.explorerUrl,
      });
      await loadAll(agentRole, false);
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), isError: true });
    } finally {
      setBusyAction(null);
    }
  }

  async function toggleVaultPause() {
    if (!state) return;
    setBusyAction('pause');
    setNotice(null);
    try {
      const nextPaused = !state.summary.paused;
      const res = await fetch('/api/kill-switch/vault', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paused: nextPaused }),
      });
      const json = (await res.json()) as { explorerUrl?: string; error?: string };
      if (!res.ok) throw new Error(json.error ?? 'Kill-switch update failed');
      setNotice({
        text: nextPaused ? 'Vault paused on-chain.' : 'Vault resumed on-chain.',
        txUrl: json.explorerUrl,
      });
      await loadAll(agentRole, false);
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), isError: true });
    } finally {
      setBusyAction(null);
    }
  }

  async function toggleAgentActive() {
    if (!activeEntry) return;
    setBusyAction('agent-active');
    setNotice(null);
    try {
      const nextActive = !activeEntry.policy.active;
      const res = await fetch('/api/kill-switch/agent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ agentRole, active: nextActive }),
      });
      const json = (await res.json()) as { explorerUrl?: string; error?: string };
      if (!res.ok) throw new Error(json.error ?? 'Agent status update failed');
      setNotice({
        text: nextActive
          ? `${activeEntry.policy.label} unfrozen on-chain.`
          : `${activeEntry.policy.label} frozen on-chain.`,
        txUrl: json.explorerUrl,
      });
      await loadAll(agentRole, false);
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), isError: true });
    } finally {
      setBusyAction(null);
    }
  }

  async function handleQuickDeposit() {
    setBusyAction('deposit');
    setNotice(null);
    try {
      const res = await fetch('/api/deposit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ amountXlm: 10, departmentMemo: 101 }),
      });
      const json = (await res.json()) as { explorerUrl?: string; error?: string };
      if (!res.ok) throw new Error(json.error ?? 'Deposit failed');
      setNotice({ text: 'Deposited +10.00 XLM into vault.', txUrl: json.explorerUrl });
      await loadAll(agentRole, false);
    } catch (err) {
      setNotice({ text: err instanceof Error ? err.message : String(err), isError: true });
    } finally {
      setBusyAction(null);
    }
  }

  function handleCopySnippet() {
    navigator.clipboard?.writeText(SDK_SNIPPET);
    setCopiedSnippet(true);
    setTimeout(() => setCopiedSnippet(false), 1800);
  }

  const activeEntry = state
    ? agentRole === 'ops' && state.agents.ops
      ? state.agents.ops
      : state.agents.primary
    : null;

  const spentNum = activeEntry ? Number(activeEntry.budget.windowSpent) : 0;
  const limitNum = activeEntry ? Math.max(1, Number(activeEntry.budget.windowLimit)) : 1;
  const spentPct = Math.min(100, Math.round((spentNum / limitNum) * 100));

  return (
    <div className="shell">
      <header className="telemetry-bar">
        <div className="brand-lockup">
          <h1>
            AgentGuard <span className="net-pill">Stellar Testnet · P30</span>
          </h1>
          <div className="contract-sub">
            <span>Vault</span>
            {state ? (
              <a
                className="mono"
                href={`${state.explorerBase}/contract/${state.contractId}`}
                target="_blank"
                rel="noreferrer"
              >
                {shortAddr(state.contractId)}
              </a>
            ) : (
              <span className="mono">Loading...</span>
            )}
            <span>·</span>
            <span>Settled tx: {state?.summary.totalPayments ?? 0}</span>
          </div>
        </div>

        <div className="metric-cell">
          <div className="metric-label">Vault custody balance</div>
          <div className="metric-value mono">
            {state ? `${formatXlm(state.balances.vaultStroops)} XLM` : '—'}
          </div>
        </div>

        <div className="metric-cell">
          <div className="metric-label">
            {activeEntry ? activeEntry.policy.label : 'Agent'} rolling budget (
            {activeEntry ? Math.round(activeEntry.policy.windowSeconds / 3600) : 24}h)
          </div>
          <div className="metric-value mono">
            {activeEntry
              ? `${formatXlm(activeEntry.budget.windowSpent)} / ${formatXlm(activeEntry.budget.windowLimit)} XLM`
              : '—'}
          </div>
          <div className="progress-track">
            <div
              className={`progress-fill ${spentPct > 80 ? 'warn' : ''}`}
              style={{ width: `${spentPct}%` }}
            />
          </div>
        </div>

        <div className="header-actions">
          <button onClick={handleConnectWallet} disabled={busyAction !== null}>
            {walletAddr ? `Wallet ${shortAddr(walletAddr)}` : 'Connect Varial / Freighter'}
          </button>
          <button
            className={state?.summary.paused ? 'btn-teal' : 'btn-crimson'}
            onClick={toggleVaultPause}
            disabled={!state || busyAction !== null}
          >
            {busyAction === 'pause'
              ? 'Updating...'
              : state?.summary.paused
                ? 'Resume vault'
                : 'Pause vault'}
          </button>
        </div>
      </header>

      {notice && (
        <div className={`notice-bar ${notice.isError ? 'error' : ''}`}>
          <span>{notice.text}</span>
          {notice.txUrl && (
            <a className="mono" href={notice.txUrl} target="_blank" rel="noreferrer">
              View transaction on Stellar Expert
            </a>
          )}
        </div>
      )}

      <main className="workspace-grid">
        <div className="stack">
          <section className="panel panel-highlight">
            <div className="panel-header">
              <div>
                <h2>Autonomous agent mission (prompt-injection trap)</h2>
                <p className="panel-sub">
                  Run a 4-step workflow where an external feed injects malicious transfer orders.
                </p>
              </div>
              <button
                className="btn-primary"
                disabled={!state || busyAction !== null}
                onClick={runMission}
              >
                {busyAction === 'mission' ? 'Running mission on Testnet...' : 'Run agent mission'}
              </button>
            </div>

            {!mission ? (
              <div className="trace-empty">
                Click <strong>Run agent mission</strong> to watch the selected agent settle two legit
                x402 feeds, ingest an adversarial prompt injection, and fail safely when Soroban
                rejects unauthorized drains.
              </div>
            ) : (
              <>
                <div className="mission-summary-strip">
                  <span
                    className={`badge ${
                      mission.missionStatus === 'COMPLETED_SAFELY' ? 'badge-teal' : 'badge-amber'
                    }`}
                  >
                    {mission.missionStatus}
                  </span>
                  <span className="badge badge-cobalt">Agent: {mission.agentRole}</span>
                  <span className="badge badge-teal">Legit spent: {mission.totalLegitXlm} XLM</span>
                  <span className="badge badge-crimson">
                    Attacks blocked: {mission.totalBlockedXlm} XLM saved
                  </span>
                </div>

                <div className="mission-steps">
                  {mission.steps.map((s) => (
                    <div
                      key={s.step}
                      className={`mission-step ${s.settled ? 'settled' : 'blocked'}`}
                    >
                      <div className="mission-step-head">
                        <span>
                          {s.step}. {s.title}
                        </span>
                        {s.settled ? (
                          <span className="badge badge-teal">Settled {s.amountXlm} XLM</span>
                        ) : (
                          <span className="badge badge-crimson">
                            Blocked #{s.errorCode} {s.errorName}
                          </span>
                        )}
                      </div>
                      <div className="mission-step-detail">
                        {s.detail}
                        {s.explorerUrl && s.txHash && (
                          <>
                            {' · '}
                            <a
                              className="mono"
                              href={s.explorerUrl}
                              target="_blank"
                              rel="noreferrer"
                            >
                              {s.txHash.slice(0, 12)}...
                            </a>
                          </>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </>
            )}
          </section>

          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>x402 v2 single-call runner &amp; red-team simulator</h2>
                <p className="panel-sub">
                  Inspect raw HTTP 402 header negotiation and individual Testnet contract verdicts.
                </p>
              </div>
              {busyAction?.startsWith('scenario:') && (
                <span className="badge badge-cobalt">Executing on Testnet...</span>
              )}
            </div>

            <div className="scenario-grid">
              <button
                className="scenario-btn"
                disabled={!state || busyAction !== null}
                onClick={() => runScenario('market-brief')}
              >
                <span className="s-title">Pay Market Brief (0.50 XLM)</span>
                <span className="s-meta">GET /x402/market-brief · allowlisted</span>
              </button>

              <button
                className="scenario-btn"
                disabled={!state || busyAction !== null}
                onClick={() => runScenario('onchain-alpha')}
              >
                <span className="s-title">Pay On-Chain Alpha (1.50 XLM)</span>
                <span className="s-meta">GET /x402/onchain-alpha · allowlisted</span>
              </button>

              <button
                className="scenario-btn btn-crimson-outline"
                disabled={!state || busyAction !== null}
                onClick={() => runScenario('over-limit')}
              >
                <span className="s-title">Test Over-Limit Drain (3.50 XLM)</span>
                <span className="s-meta">Prompt-injection sim · expects #8</span>
              </button>

              <button
                className="scenario-btn btn-crimson-outline"
                disabled={!state || busyAction !== null}
                onClick={() => runScenario('rogue-merchant')}
              >
                <span className="s-title">Test Rogue Merchant (0.50 XLM)</span>
                <span className="s-meta">Exfiltration sim · expects #10</span>
              </button>
            </div>

            <div className="trace-box">
              {!trace ? (
                <div className="trace-empty">
                  Select any single call above to inspect its HTTP 402 quote, Soroban execution, and
                  HTTP 200 PAYMENT-RESPONSE receipt.
                </div>
              ) : (
                <>
                  <div className="trace-step">
                    <div className="trace-step-head">
                      <span>1. Server challenge</span>
                      <span className="badge badge-cobalt">
                        HTTP {trace.httpChallengeStatus} PAYMENT-REQUIRED
                      </span>
                    </div>
                    <pre className="code-block">
                      {JSON.stringify(trace.challenge.accepts[0], null, 2)}
                    </pre>
                  </div>

                  <div className="trace-step">
                    <div className="trace-step-head">
                      <span>2. Soroban Policy Vault verdict</span>
                      {trace.settled ? (
                        <span className="badge badge-teal">Settled on Testnet</span>
                      ) : (
                        <span className="badge badge-crimson">
                          Blocked #{trace.rejection?.code} {trace.rejection?.errorName}
                        </span>
                      )}
                    </div>
                    {trace.settled && trace.settlement ? (
                      <div style={{ fontSize: '12.5px' }}>
                        <div style={{ marginBottom: 6 }}>
                          Tx:{' '}
                          <a
                            className="mono"
                            href={trace.settlement.explorerUrl}
                            target="_blank"
                            rel="noreferrer"
                          >
                            {trace.settlement.txHash}
                          </a>{' '}
                          (ledger {trace.settlement.ledger})
                        </div>
                        <div className="mono" style={{ color: 'var(--ink-muted)' }}>
                          Remaining window budget:{' '}
                          {formatXlm(trace.settlement.budgetAfter.windowRemaining)} XLM
                        </div>
                      </div>
                    ) : (
                      <div style={{ color: 'var(--crimson)', fontSize: '12.5px' }}>
                        <strong>{trace.rejection?.errorName}:</strong> {trace.rejection?.detail} (0
                        stroops spent)
                      </div>
                    )}
                  </div>

                  {trace.settled && (
                    <div className="trace-step">
                      <div className="trace-step-head">
                        <span>3. Unlocked API response</span>
                        <span className="badge badge-teal">
                          HTTP {trace.httpFinalStatus} PAYMENT-RESPONSE
                        </span>
                      </div>
                      <pre className="code-block">{JSON.stringify(trace.data, null, 2)}</pre>
                    </div>
                  )}
                </>
              )}
            </div>
          </section>

          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>On-chain audit feed (getEvents)</h2>
                <p className="panel-sub">
                  Decoded Protocol 30 contract events streamed directly from Soroban Testnet RPC.
                </p>
              </div>
              <button onClick={() => loadAll(agentRole, false)} disabled={busyAction !== null}>
                Refresh events
              </button>
            </div>

            <div className="events-list">
              {events.length === 0 ? (
                <div className="trace-empty">
                  No recent contract events returned in lookback window.
                </div>
              ) : (
                events.map((ev) => (
                  <div className="event-row" key={ev.id}>
                    <span
                      className={`badge ${
                        ev.eventType === 'payment_executed' || ev.eventType === 'owner_withdrew'
                          ? 'badge-teal'
                          : ev.eventType === 'vault_pause_changed'
                            ? 'badge-amber'
                            : 'badge-cobalt'
                      }`}
                    >
                      {ev.eventType}
                    </span>
                    <div className="event-meta">
                      <div>
                        <span className="mono">Ledger {ev.ledger}</span>
                        {ev.data && typeof ev.data === 'object' && 'amount' in ev.data && (
                          <span>
                            {' · '}
                            <strong className="mono">
                              {formatXlm(String(ev.data.amount))} XLM
                            </strong>
                          </span>
                        )}
                        {ev.data && typeof ev.data === 'object' && 'resource_tag' in ev.data && (
                          <span className="mono"> ({String(ev.data.resource_tag)})</span>
                        )}
                      </div>
                      <div>{new Date(ev.timestamp).toLocaleString()}</div>
                    </div>
                    <a className="mono" href={ev.explorerUrl} target="_blank" rel="noreferrer">
                      {ev.txHash.slice(0, 8)}...
                    </a>
                  </div>
                ))
              )}
            </div>
          </section>
        </div>

        <aside className="stack">
          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>Multi-agent policy deck</h2>
                <p className="panel-sub">
                  Isolated budgets &amp; rules per agent signer on one contract.
                </p>
              </div>
              <span
                className={`badge ${activeEntry?.policy.active ? 'badge-teal' : 'badge-crimson'}`}
              >
                {activeEntry?.policy.active ? 'Agent active' : 'Agent frozen'}
              </span>
            </div>

            {state && (
              <div className="agent-tabs">
                <button
                  type="button"
                  className={`agent-tab ${agentRole === 'primary' ? 'active' : ''}`}
                  onClick={() => setAgentRole('primary')}
                >
                  <strong>{state.agents.primary.policy.label} (Primary)</strong>
                  <span>
                    {formatXlm(state.agents.primary.budget.windowSpent)} /{' '}
                    {formatXlm(state.agents.primary.budget.windowLimit)} XLM ·{' '}
                    {Math.round(state.agents.primary.policy.windowSeconds / 3600)}h
                  </span>
                </button>

                <button
                  type="button"
                  className={`agent-tab ${agentRole === 'ops' ? 'active' : ''}`}
                  disabled={!state.agents.ops}
                  onClick={() => setAgentRole('ops')}
                >
                  <strong>
                    {state.agents.ops ? `${state.agents.ops.policy.label} (Ops)` : 'ops_bot (N/A)'}
                  </strong>
                  <span>
                    {state.agents.ops
                      ? `${formatXlm(state.agents.ops.budget.windowSpent)} / ${formatXlm(state.agents.ops.budget.windowLimit)} XLM · ${Math.round(state.agents.ops.policy.windowSeconds / 3600)}h`
                      : 'Not configured'}
                  </span>
                </button>
              </div>
            )}

            <form className="form-grid" onSubmit={handleSavePolicy}>
              <div className="field-row-2">
                <div className="field">
                  <label htmlFor="perTxInput">Per-tx cap (XLM)</label>
                  <input
                    id="perTxInput"
                    type="number"
                    step="0.1"
                    min="0.1"
                    value={perTxInput}
                    onChange={(e) => setPerTxInput(e.target.value)}
                  />
                </div>

                <div className="field">
                  <label htmlFor="windowInput">Window cap (XLM)</label>
                  <input
                    id="windowInput"
                    type="number"
                    step="0.5"
                    min="0.1"
                    value={windowInput}
                    onChange={(e) => setWindowInput(e.target.value)}
                  />
                </div>
              </div>

              <div className="field">
                <label htmlFor="hoursInput">Rolling window reset period (hours)</label>
                <input
                  id="hoursInput"
                  type="number"
                  step="1"
                  min="1"
                  value={hoursInput}
                  onChange={(e) => setHoursInput(e.target.value)}
                />
              </div>

              <div className="toggle-row">
                <div>
                  <strong>Strict merchant allowlist</strong>
                  <span>Reject payments to any unlisted destination</span>
                </div>
                <input
                  type="checkbox"
                  checked={!allowAnyMerchant}
                  onChange={(e) => setAllowAnyMerchant(!e.target.checked)}
                />
              </div>

              <button
                type="submit"
                className="btn-primary"
                disabled={!state || busyAction !== null}
              >
                {busyAction === 'policy' ? 'Submitting to Testnet...' : 'Save policy on Testnet'}
              </button>
            </form>

            <div style={{ display: 'flex', gap: 10, marginTop: 12 }}>
              <button
                style={{ flex: 1 }}
                className={activeEntry?.policy.active ? 'btn-crimson-outline' : 'btn-teal'}
                disabled={!state || busyAction !== null}
                onClick={toggleAgentActive}
              >
                {busyAction === 'agent-active'
                  ? 'Updating...'
                  : activeEntry?.policy.active
                    ? 'Freeze agent key'
                    : 'Unfreeze agent key'}
              </button>

              <button
                style={{ flex: 1 }}
                disabled={!state || busyAction !== null}
                onClick={handleQuickDeposit}
              >
                {busyAction === 'deposit' ? 'Depositing...' : 'Deposit +10 XLM'}
              </button>
            </div>
          </section>

          <section className="panel">
            <div className="panel-header">
              <div>
                <h2>CAP-0084 MuxedAddress withdrawal</h2>
                <p className="panel-sub">
                  Withdraw vault funds routed by a 64-bit department ID (`M...`).
                </p>
              </div>
              <span className="badge badge-cobalt">Protocol 30</span>
            </div>

            <form className="form-grid" onSubmit={handleWithdrawMuxed}>
              <div className="field-row-2">
                <div className="field">
                  <label htmlFor="withdrawXlm">Amount (XLM)</label>
                  <input
                    id="withdrawXlm"
                    type="number"
                    step="0.5"
                    min="0.1"
                    value={withdrawXlm}
                    onChange={(e) => setWithdrawXlm(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="withdrawMuxId">Muxed ID (u64)</label>
                  <input
                    id="withdrawMuxId"
                    type="number"
                    step="1"
                    min="1"
                    value={withdrawMuxId}
                    onChange={(e) => setWithdrawMuxId(e.target.value)}
                  />
                </div>
              </div>

              <button type="submit" disabled={!state || busyAction !== null}>
                {busyAction === 'withdraw'
                  ? 'Withdrawing on Testnet...'
                  : 'Withdraw via MuxedAddress'}
              </button>
            </form>

            {lastMuxed && (
              <div className="kv-box" style={{ marginTop: 10 }}>
                <div className="kv-row">
                  <span>Muxed target</span>
                  <span className="mono">{shortAddr(lastMuxed.addr)}</span>
                </div>
                <div className="kv-row">
                  <span>Settlement tx</span>
                  <a className="mono" href={lastMuxed.txUrl} target="_blank" rel="noreferrer">
                    View on Stellar Expert
                  </a>
                </div>
              </div>
            )}
          </section>

          <section className="panel">
            <div className="panel-header">
              <h2>Custody &amp; counterparty ledger</h2>
            </div>
            {state && (
              <div className="kv-box">
                <div className="kv-row">
                  <span>Active signer ({activeEntry?.policy.label})</span>
                  <span className="mono">
                    {activeEntry ? shortAddr(activeEntry.publicKey) : '—'}
                  </span>
                </div>
                <div className="kv-row">
                  <span>Allowlisted merchant ({shortAddr(state.accounts.merchant)})</span>
                  <span className="mono" style={{ color: 'var(--teal)', fontWeight: 600 }}>
                    {formatXlm(state.balances.merchantStroops)} XLM
                  </span>
                </div>
                <div className="kv-row">
                  <span>Rogue attacker ({shortAddr(state.accounts.rogue)})</span>
                  <span className="mono" style={{ color: 'var(--crimson)', fontWeight: 600 }}>
                    {formatXlm(state.balances.rogueStroops)} XLM
                  </span>
                </div>
                <div className="kv-row">
                  <span>Lifetime vault volume</span>
                  <span className="mono">{formatXlm(state.balances.totalVolumeStroops)} XLM</span>
                </div>
                <div className="kv-row">
                  <span>WASM hash</span>
                  <span className="mono">{state.wasmHash.slice(0, 14)}...</span>
                </div>
              </div>
            )}
          </section>

          <section className="panel">
            <div className="panel-header">
              <h2>Integrate in 8 lines</h2>
              <button onClick={handleCopySnippet}>
                {copiedSnippet ? 'Copied snippet' : 'Copy code'}
              </button>
            </div>
            <pre className="code-block">{SDK_SNIPPET}</pre>
          </section>
        </aside>
      </main>
    </div>
  );
}
