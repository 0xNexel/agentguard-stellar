import { rpc, scValToNative, xdr } from '@stellar/stellar-sdk';
import type { VaultEventRecord } from './types.js';

function normalizeValue(val: unknown): unknown {
  if (typeof val === 'bigint') {
    return val.toString();
  }
  if (val instanceof Uint8Array || Buffer.isBuffer(val)) {
    return Buffer.from(val).toString('hex');
  }
  if (Array.isArray(val)) {
    return val.map(normalizeValue);
  }
  if (val && typeof val === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = normalizeValue(v);
    }
    return out;
  }
  return val;
}

function decodeScValSafe(item: xdr.ScVal | string): unknown {
  try {
    const scVal = typeof item === 'string' ? xdr.ScVal.fromXDR(item, 'base64') : item;
    return normalizeValue(scValToNative(scVal));
  } catch {
    return String(item);
  }
}

/**
 * Fetches and decodes Protocol 30 #[contractevent] records for AgentGuardVault
 * via Soroban RPC getEvents.
 */
export async function fetchVaultEvents(options: {
  rpcUrl: string;
  contractId: string;
  limit?: number;
  startLedger?: number;
  explorerBase?: string;
}): Promise<VaultEventRecord[]> {
  const {
    rpcUrl,
    contractId,
    limit = 30,
    explorerBase = 'https://stellar.expert/explorer/testnet',
  } = options;

  const server = new rpc.Server(rpcUrl);
  let startLedger = options.startLedger;
  if (!startLedger) {
    const latest = await server.getLatestLedger();
    startLedger = Math.max(1, latest.sequence - 10_000);
  }

  const response = await server.getEvents({
    startLedger,
    filters: [
      {
        type: 'contract',
        contractIds: [contractId],
      },
    ],
    limit,
  });

  const events = (response.events ?? []).map((ev) => {
    const decodedTopics = (ev.topic ?? []).map((t) => decodeScValSafe(t));
    const decodedData = decodeScValSafe(ev.value);
    const eventType = typeof decodedTopics[0] === 'string' ? decodedTopics[0] : 'contract_event';

    return {
      id: ev.id,
      ledger: ev.ledger,
      timestamp: ev.ledgerClosedAt,
      txHash: ev.txHash,
      eventType,
      topics: decodedTopics,
      data: decodedData,
      explorerUrl: `${explorerBase}/tx/${ev.txHash}`,
    };
  });

  return events.reverse();
}
