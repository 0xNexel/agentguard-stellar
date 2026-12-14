import crypto from 'node:crypto';
import {
  parseVaultError,
  type BudgetStatus,
  type X402PaymentRequired,
  type X402PaymentResponse,
  type X402PaymentSignature,
} from './types.js';
import type { AgentGuardClient } from './vault.js';

export function encodeX402Header(payload: unknown): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64');
}

export function decodeX402Header<T = unknown>(headerValue: string): T {
  const json = Buffer.from(headerValue.trim(), 'base64').toString('utf8');
  return JSON.parse(json) as T;
}

export function createPaymentRequiredPayload(params: {
  url: string;
  description: string;
  asset: string;
  amountStroops: bigint | string;
  payTo: string;
  resourceTag: string;
  network?: 'stellar:testnet' | 'stellar:pubnet';
  maxTimeoutSeconds?: number;
}): X402PaymentRequired {
  return {
    x402Version: 2,
    resource: {
      url: params.url,
      description: params.description,
      mimeType: 'application/json',
    },
    accepts: [
      {
        scheme: 'exact',
        network: params.network ?? 'stellar:testnet',
        asset: params.asset,
        amount: String(params.amountStroops),
        payTo: params.payTo,
        maxTimeoutSeconds: params.maxTimeoutSeconds ?? 120,
        extra: {
          resourceTag: params.resourceTag,
          description: params.description,
        },
      },
    ],
  };
}

export interface X402TraceResult {
  settled: boolean;
  url: string;
  httpChallengeStatus: number;
  challenge: X402PaymentRequired;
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
  paymentResponse?: X402PaymentResponse;
  data?: unknown;
}

function serializeBudget(b: BudgetStatus) {
  return {
    windowSpent: b.windowSpent.toString(),
    windowRemaining: b.windowRemaining.toString(),
    windowLimit: b.windowLimit.toString(),
    perTxLimit: b.perTxLimit.toString(),
    txCount: b.txCount,
    lifetimeSpent: b.lifetimeSpent.toString(),
  };
}

/**
 * Executes a full x402 v2 request flow backed by an on-chain AgentGuardVault:
 *   1. Requests resource and decodes HTTP 402 PAYMENT-REQUIRED.
 *   2. Attempts vault.executePayment(...) on Stellar Testnet with the agent signer.
 *   3. Returns exact on-chain policy rejection if blocked, or retries with PAYMENT-SIGNATURE if settled.
 */
export async function executeX402Fetch(options: {
  url: string;
  vaultClient: AgentGuardClient;
  agentSecret: string;
  explorerBase?: string;
}): Promise<X402TraceResult> {
  const {
    url,
    vaultClient,
    agentSecret,
    explorerBase = 'https://stellar.expert/explorer/testnet',
  } = options;

  const firstRes = await fetch(url, { method: 'GET' });
  if (firstRes.status !== 402) {
    throw new Error(`Expected HTTP 402 Payment Required from ${url}, received ${firstRes.status}`);
  }

  const requiredHeader =
    firstRes.headers.get('payment-required') ?? firstRes.headers.get('PAYMENT-REQUIRED');
  if (!requiredHeader) {
    throw new Error(`HTTP 402 response from ${url} is missing PAYMENT-REQUIRED header`);
  }

  const challenge = decodeX402Header<X402PaymentRequired>(requiredHeader);
  const accept = challenge.accepts[0];
  if (!accept) {
    throw new Error('PAYMENT-REQUIRED challenge contains no acceptable payment options');
  }

  const paymentId = crypto.randomBytes(32);
  const paymentIdHex = paymentId.toString('hex');
  const resourceTag = accept.extra?.resourceTag ?? 'x402_api';

  let settledTx: { txHash: string; ledger: number; result: BudgetStatus };
  try {
    settledTx = await vaultClient.executePayment({
      agentSecret,
      asset: accept.asset,
      merchant: accept.payTo,
      amount: BigInt(accept.amount),
      paymentId,
      resourceTag,
    });
  } catch (err) {
    const vaultErr = parseVaultError(err);
    if (vaultErr) {
      return {
        settled: false,
        url,
        httpChallengeStatus: firstRes.status,
        challenge,
        rejection: {
          code: vaultErr.code,
          errorName: vaultErr.errorName,
          detail: vaultErr.detail,
        },
      };
    }
    throw err;
  }

  const agentKeypairPublic = vaultClient.publicKeyFromSecret(agentSecret);
  const sigPayload: X402PaymentSignature = {
    x402Version: 2,
    scheme: 'exact',
    network: accept.network,
    payload: {
      txHash: settledTx.txHash,
      contractId: vaultClient.contractId,
      agent: agentKeypairPublic,
      paymentIdHex,
      asset: accept.asset,
      payTo: accept.payTo,
      amount: accept.amount,
    },
  };

  const paidRes = await fetch(url, {
    method: 'GET',
    headers: {
      'PAYMENT-SIGNATURE': encodeX402Header(sigPayload),
    },
  });

  const respHeader =
    paidRes.headers.get('payment-response') ?? paidRes.headers.get('PAYMENT-RESPONSE');
  const paymentResponse = respHeader
    ? decodeX402Header<X402PaymentResponse>(respHeader)
    : undefined;

  const data = await paidRes.json().catch(() => null);
  if (!paidRes.ok) {
    throw new Error(
      `Resource server rejected settled proof with HTTP ${paidRes.status}: ${JSON.stringify(data)}`,
    );
  }

  return {
    settled: true,
    url,
    httpChallengeStatus: firstRes.status,
    challenge,
    settlement: {
      txHash: settledTx.txHash,
      ledger: settledTx.ledger,
      explorerUrl: `${explorerBase}/tx/${settledTx.txHash}`,
      paymentIdHex,
      budgetAfter: serializeBudget(settledTx.result),
    },
    httpFinalStatus: paidRes.status,
    paymentResponse,
    data,
  };
}
