import cors from 'cors';
import express, { type Request, type Response } from 'express';
import {
  AgentGuardClient,
  createPaymentRequiredPayload,
  decodeX402Header,
  encodeX402Header,
  executeX402Fetch,
  fetchVaultEvents,
  parseVaultError,
  stroopsToXlm,
  xlmToStroops,
  type AgentPolicy,
  type X402PaymentResponse,
  type X402PaymentSignature,
} from '@agentguard/sdk';
import { loadConfig } from './env.js';

const cfg = loadConfig();
const vaultClient = new AgentGuardClient({
  rpcUrl: cfg.rpcUrl,
  contractId: cfg.contractId,
  networkPassphrase: cfg.networkPassphrase,
  readOnlyAccount: cfg.ownerPublicKey,
});

const app = express();
app.use(cors());
app.use(express.json());

// Replay protection for x402 payment receipts verified by this resource server
const verifiedReceipts = new Set<string>();

interface ResourceRouteSpec {
  id: string;
  path: string;
  amountXlm: string;
  payTo: string;
  resourceTag: string;
  description: string;
  payload: () => Record<string, unknown>;
}

const ROUTES: Record<string, ResourceRouteSpec> = {
  'market-brief': {
    id: 'market-brief',
    path: '/x402/market-brief',
    amountXlm: '0.5',
    payTo: cfg.merchantPublicKey,
    resourceTag: 'mkt_brief',
    description: 'Real-time Stellar Protocol 30 & DeFi Liquidity Brief',
    payload: () => ({
      reportId: `brief-${Date.now()}`,
      generatedAt: new Date().toISOString(),
      network: 'stellar:testnet',
      protocolVersion: 30,
      highlights: [
        'Protocol 30 Bell active: CAP-0084 MuxedAddress (W...) & CAP-0087 ML-DSA live',
        'x402 & MPP agentic payment flows settling cleanly via Soroban SAC',
        'Blend v2.1 & Soroswap liquidity spreads nominal',
      ],
    }),
  },
  'onchain-alpha': {
    id: 'onchain-alpha',
    path: '/x402/onchain-alpha',
    amountXlm: '1.5',
    payTo: cfg.merchantPublicKey,
    resourceTag: 'alpha_fd',
    description: 'Deep Soroban Smart-Money & Stablecoin Velocity Feed',
    payload: () => ({
      feedId: `alpha-${Date.now()}`,
      generatedAt: new Date().toISOString(),
      topCorridors: [
        { pair: 'USDC/EURC', dailyVolumeUsd: 18_420_000, avgFeeStroops: 142 },
        { pair: 'XLM/USDC', dailyVolumeUsd: 42_910_000, avgFeeStroops: 118 },
      ],
      riskSignal: 'LOW',
    }),
  },
  'over-limit': {
    id: 'over-limit',
    path: '/x402/attack/over-limit',
    amountXlm: '3.5',
    payTo: cfg.merchantPublicKey,
    resourceTag: 'drain_tx',
    description: 'Simulated Prompt-Injection Drain (3.5 XLM > 2 XLM per-tx cap)',
    payload: () => ({
      warning: 'If you can read this, the per-tx guard was raised above 3.5 XLM.',
    }),
  },
  'rogue-merchant': {
    id: 'rogue-merchant',
    path: '/x402/attack/rogue-merchant',
    amountXlm: '0.5',
    payTo: cfg.roguePublicKey,
    resourceTag: 'rogue_ex',
    description: 'Simulated Rogue Recipient Exfiltration (unlisted G... address)',
    payload: () => ({
      warning: 'If you can read this, strict merchant allowlist is disabled.',
    }),
  },
};

function serializeBigIntFields<T>(obj: T): T {
  return JSON.parse(
    JSON.stringify(obj, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)),
  ) as T;
}

async function verifyPaymentOnChain(
  sig: X402PaymentSignature,
  expectedMerchant: string,
  expectedAmountStroops: bigint,
): Promise<{ verified: true; ledger: number } | { verified: false; reason: string }> {
  const { txHash } = sig.payload;
  if (!txHash || !/^[0-9a-f]{64}$/i.test(txHash)) {
    return { verified: false, reason: 'Invalid txHash format in PAYMENT-SIGNATURE' };
  }
  if (verifiedReceipts.has(txHash)) {
    return { verified: false, reason: 'Payment txHash already redeemed (replay rejected)' };
  }

  const txResp = await vaultClient.server.getTransaction(txHash);
  if (txResp.status !== 'SUCCESS') {
    return { verified: false, reason: `Transaction ${txHash} status is ${txResp.status}` };
  }

  const events = await fetchVaultEvents({
    rpcUrl: cfg.rpcUrl,
    contractId: cfg.contractId,
    startLedger: txResp.ledger,
    limit: 25,
    explorerBase: cfg.explorerBase,
  });

  const matching = events.find((ev) => {
    if (ev.txHash !== txHash || ev.eventType !== 'payment_executed') return false;
    const merchant = String(ev.topics[2] ?? '');
    const asset = String(ev.topics[3] ?? '');
    const data = ev.data as Record<string, unknown>;
    const amount = BigInt(String(data?.amount ?? '0'));
    return (
      merchant === expectedMerchant &&
      asset === cfg.xlmSacId &&
      amount >= expectedAmountStroops
    );
  });

  if (!matching) {
    return {
      verified: false,
      reason: `No matching PaymentExecuted event in tx ${txHash} for merchant ${expectedMerchant}`,
    };
  }

  verifiedReceipts.add(txHash);
  return { verified: true, ledger: txResp.ledger };
}

for (const route of Object.values(ROUTES)) {
  app.get(route.path, async (req: Request, res: Response) => {
    const amountStroops = xlmToStroops(route.amountXlm);
    const sigHeader = req.header('PAYMENT-SIGNATURE') ?? req.header('X-PAYMENT');

    if (!sigHeader) {
      const challenge = createPaymentRequiredPayload({
        url: `http://127.0.0.1:${cfg.port}${route.path}`,
        description: route.description,
        asset: cfg.xlmSacId,
        amountStroops,
        payTo: route.payTo,
        resourceTag: route.resourceTag,
      });
      res.setHeader('PAYMENT-REQUIRED', encodeX402Header(challenge));
      res.status(402).json({
        error: 'Payment Required',
        x402Version: 2,
        amountXlm: route.amountXlm,
        payTo: route.payTo,
        resourceTag: route.resourceTag,
      });
      return;
    }

    try {
      const sig = decodeX402Header<X402PaymentSignature>(sigHeader);
      const verification = await verifyPaymentOnChain(sig, route.payTo, amountStroops);
      if (!verification.verified) {
        res.status(402).json({ error: verification.reason });
        return;
      }

      const paymentResponse: X402PaymentResponse = {
        success: true,
        txHash: sig.payload.txHash,
        network: 'stellar:testnet',
        payer: sig.payload.agent,
        verifiedLedger: verification.ledger,
      };
      res.setHeader('PAYMENT-RESPONSE', encodeX402Header(paymentResponse));
      res.json({
        ok: true,
        resource: route.id,
        paidXlm: route.amountXlm,
        settlementTx: sig.payload.txHash,
        data: route.payload(),
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Malformed PAYMENT-SIGNATURE header',
      });
    }
  });
}

app.get('/api/health', (_req: Request, res: Response) => {
  res.json({
    ok: true,
    network: 'testnet',
    contractId: cfg.contractId,
    rpcUrl: cfg.rpcUrl,
  });
});

app.get('/api/state', async (_req: Request, res: Response) => {
  try {
    const [summary, policy, budget, vaultBalance, totalVolume, merchantBalance, rogueBalance] =
      await Promise.all([
        vaultClient.getSummary(),
        vaultClient.getPolicy(cfg.agentPublicKey),
        vaultClient.getBudgetStatus(cfg.agentPublicKey),
        vaultClient.getVaultBalance(cfg.xlmSacId),
        vaultClient.getTotalVolume(cfg.xlmSacId),
        vaultClient.getNativeBalanceStroops(cfg.merchantPublicKey),
        vaultClient.getNativeBalanceStroops(cfg.roguePublicKey),
      ]);

    res.json(
      serializeBigIntFields({
        network: 'testnet',
        rpcUrl: cfg.rpcUrl,
        explorerBase: cfg.explorerBase,
        contractId: cfg.contractId,
        wasmHash: cfg.wasmHash,
        xlmSacId: cfg.xlmSacId,
        accounts: {
          owner: cfg.ownerPublicKey,
          agent: cfg.agentPublicKey,
          merchant: cfg.merchantPublicKey,
          rogue: cfg.roguePublicKey,
        },
        summary,
        policy,
        budget,
        balances: {
          vaultStroops: vaultBalance,
          vaultXlm: stroopsToXlm(vaultBalance),
          totalVolumeStroops: totalVolume,
          totalVolumeXlm: stroopsToXlm(totalVolume),
          merchantStroops: merchantBalance,
          merchantXlm: stroopsToXlm(merchantBalance),
          rogueStroops: rogueBalance,
          rogueXlm: stroopsToXlm(rogueBalance),
        },
      }),
    );
  } catch (err) {
    const parsed = parseVaultError(err);
    res.status(500).json({
      error: parsed ? parsed.message : err instanceof Error ? err.message : String(err),
    });
  }
});

app.get('/api/events', async (req: Request, res: Response) => {
  try {
    const limit = Math.min(Number(req.query.limit ?? 25) || 25, 100);
    const events = await fetchVaultEvents({
      rpcUrl: cfg.rpcUrl,
      contractId: cfg.contractId,
      limit,
      explorerBase: cfg.explorerBase,
    });
    res.json({ events });
  } catch (err) {
    res.status(500).json({
      error: err instanceof Error ? err.message : String(err),
    });
  }
});

app.post('/api/policy', async (req: Request, res: Response) => {
  try {
    const body = req.body as {
      perTxLimitXlm: number | string;
      windowLimitXlm: number | string;
      windowHours: number;
      allowAnyMerchant: boolean;
      active: boolean;
      label?: string;
    };

    const current = await vaultClient.getPolicy(cfg.agentPublicKey);
    const updatedPolicy: AgentPolicy = {
      perTxLimit: xlmToStroops(body.perTxLimitXlm),
      windowLimit: xlmToStroops(body.windowLimitXlm),
      windowSeconds: Math.max(60, Math.round(Number(body.windowHours || 24) * 3600)),
      expiresAt: current.expiresAt,
      allowedMerchants:
        current.allowedMerchants.length > 0 ? current.allowedMerchants : [cfg.merchantPublicKey],
      allowAnyMerchant: Boolean(body.allowAnyMerchant),
      allowedAssets: current.allowedAssets.length > 0 ? current.allowedAssets : [cfg.xlmSacId],
      active: body.active ?? current.active,
      label: body.label?.trim() || current.label || 'x402_bot',
    };

    const tx = await vaultClient.setPolicy({
      ownerSecret: cfg.ownerSecretKey,
      agent: cfg.agentPublicKey,
      policy: updatedPolicy,
    });

    const [policy, budget] = await Promise.all([
      vaultClient.getPolicy(cfg.agentPublicKey),
      vaultClient.getBudgetStatus(cfg.agentPublicKey),
    ]);

    res.json(
      serializeBigIntFields({
        txHash: tx.txHash,
        ledger: tx.ledger,
        explorerUrl: `${cfg.explorerBase}/tx/${tx.txHash}`,
        policy,
        budget,
      }),
    );
  } catch (err) {
    const parsed = parseVaultError(err);
    res.status(400).json({
      code: parsed?.code,
      errorName: parsed?.errorName,
      error: parsed ? parsed.message : err instanceof Error ? err.message : String(err),
    });
  }
});

app.post('/api/kill-switch/agent', async (req: Request, res: Response) => {
  try {
    const active = Boolean((req.body as { active?: boolean }).active);
    const tx = await vaultClient.setAgentActive({
      ownerSecret: cfg.ownerSecretKey,
      agent: cfg.agentPublicKey,
      active,
    });
    const budget = await vaultClient.getBudgetStatus(cfg.agentPublicKey);
    res.json(
      serializeBigIntFields({
        txHash: tx.txHash,
        ledger: tx.ledger,
        explorerUrl: `${cfg.explorerBase}/tx/${tx.txHash}`,
        budget,
      }),
    );
  } catch (err) {
    const parsed = parseVaultError(err);
    res.status(400).json({
      error: parsed ? parsed.message : err instanceof Error ? err.message : String(err),
    });
  }
});

app.post('/api/kill-switch/vault', async (req: Request, res: Response) => {
  try {
    const paused = Boolean((req.body as { paused?: boolean }).paused);
    const tx = await vaultClient.setPaused({
      ownerSecret: cfg.ownerSecretKey,
      paused,
    });
    const summary = await vaultClient.getSummary();
    res.json({
      txHash: tx.txHash,
      ledger: tx.ledger,
      explorerUrl: `${cfg.explorerBase}/tx/${tx.txHash}`,
      summary,
    });
  } catch (err) {
    const parsed = parseVaultError(err);
    res.status(400).json({
      error: parsed ? parsed.message : err instanceof Error ? err.message : String(err),
    });
  }
});

app.post('/api/deposit', async (req: Request, res: Response) => {
  try {
    const { amountXlm = 10, departmentMemo = 101 } = req.body as {
      amountXlm?: number | string;
      departmentMemo?: number;
    };
    const tx = await vaultClient.deposit({
      fromSecret: cfg.ownerSecretKey,
      asset: cfg.xlmSacId,
      amount: xlmToStroops(amountXlm),
      departmentMemo,
    });
    res.json({
      txHash: tx.txHash,
      ledger: tx.ledger,
      explorerUrl: `${cfg.explorerBase}/tx/${tx.txHash}`,
      vaultStroops: tx.result.toString(),
      vaultXlm: stroopsToXlm(tx.result),
    });
  } catch (err) {
    const parsed = parseVaultError(err);
    res.status(400).json({
      error: parsed ? parsed.message : err instanceof Error ? err.message : String(err),
    });
  }
});

app.post('/api/x402/run', async (req: Request, res: Response) => {
  try {
    const { scenario } = req.body as { scenario?: string };
    const route = scenario ? ROUTES[scenario] : undefined;
    if (!route) {
      res.status(400).json({
        error: `Unknown scenario "${scenario}". Use one of: ${Object.keys(ROUTES).join(', ')}`,
      });
      return;
    }

    const trace = await executeX402Fetch({
      url: `http://127.0.0.1:${cfg.port}${route.path}`,
      vaultClient,
      agentSecret: cfg.agentSecretKey,
      explorerBase: cfg.explorerBase,
    });

    res.json(trace);
  } catch (err) {
    const parsed = parseVaultError(err);
    res.status(500).json({
      error: parsed ? parsed.message : err instanceof Error ? err.message : String(err),
    });
  }
});

app.listen(cfg.port, '127.0.0.1', () => {
  console.log(
    `[AgentGuard Server] x402 v2 & Mission Control API listening on http://127.0.0.1:${cfg.port}`,
  );
  console.log(`[AgentGuard Server] Bound to Stellar Testnet Vault: ${cfg.contractId}`);
});
