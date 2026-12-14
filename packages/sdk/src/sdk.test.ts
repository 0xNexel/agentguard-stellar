import assert from 'node:assert/strict';
import test from 'node:test';
import { Address, Keypair } from '@stellar/stellar-sdk';
import {
  VAULT_ERROR_MAP,
  parseVaultError,
  stroopsToXlm,
  xlmToStroops,
} from './types.js';
import { buildMuxedAddress, VaultContractError, type AgentGuardClient } from './vault.js';
import {
  createPaymentRequiredPayload,
  decodeX402Header,
  encodeX402Header,
  executeX402Fetch,
} from './x402.js';

test('stroopsToXlm and xlmToStroops round-trip cleanly', () => {
  assert.equal(stroopsToXlm(5_000_000n), '0.5');
  assert.equal(stroopsToXlm(20_000_000n), '2');
  assert.equal(stroopsToXlm(12_345_678n), '1.2345678');
  assert.equal(stroopsToXlm(0n), '0');
  assert.equal(xlmToStroops('0.5'), 5_000_000n);
  assert.equal(xlmToStroops(2), 20_000_000n);
  assert.equal(xlmToStroops('1.25'), 12_500_000n);
});

test('stroopsToXlm handles negative amounts and xlmToStroops rejects invalid input', () => {
  assert.equal(stroopsToXlm(-15_000_000n), '-1.5');
  assert.throws(() => xlmToStroops('not-a-number'), /Invalid XLM amount/);
  assert.throws(() => xlmToStroops(''), /Invalid XLM amount/);
});

test('parseVaultError maps all 14 Soroban Error(Contract, #N) codes', () => {
  assert.equal(Object.keys(VAULT_ERROR_MAP).length, 14);
  for (let code = 1; code <= 14; code++) {
    const parsed = parseVaultError(`HostError: Error(Contract, #${code})`);
    assert.ok(parsed);
    assert.equal(parsed.code, code);
    assert.equal(parsed.errorName, VAULT_ERROR_MAP[code].name);
  }
  assert.equal(parseVaultError(new Error('unrelated network error')), null);
});

test('buildMuxedAddress produces valid CAP-0084 M... muxed account strkey and ScVal', () => {
  const base = Keypair.random().publicKey();
  const muxed = buildMuxedAddress(base, 9001);
  assert.ok(muxed.startsWith('M'));
  const scv = Address.fromString(muxed).toScVal();
  assert.equal(Address.fromScVal(scv).toString(), muxed);
});

test('x402 v2 PAYMENT-REQUIRED header encodes and decodes spec fields', () => {
  const payload = createPaymentRequiredPayload({
    url: 'http://127.0.0.1:4020/x402/market-brief',
    description: 'Stellar Market Brief API',
    asset: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    amountStroops: 5_000_000n,
    payTo: 'GCTKPVT4UQGUTCNSIFSA75CWUNP7H3LJY7BFAK62WL3O3PIHWLSMFB2B',
    resourceTag: 'mkt_brief',
  });

  const encoded = encodeX402Header(payload);
  const decoded = decodeX402Header<typeof payload>(encoded);

  assert.equal(decoded.x402Version, 2);
  assert.equal(decoded.accepts.length, 1);
  assert.equal(decoded.accepts[0].scheme, 'exact');
  assert.equal(decoded.accepts[0].network, 'stellar:testnet');
  assert.equal(decoded.accepts[0].amount, '5000000');
  assert.equal(decoded.accepts[0].extra?.resourceTag, 'mkt_brief');
});

function makeChallengeResponse(amountStroops: bigint, payTo: string, tag: string) {
  const challenge = createPaymentRequiredPayload({
    url: 'http://127.0.0.1:4020/x402/test',
    description: 'Mock API',
    asset: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    amountStroops,
    payTo,
    resourceTag: tag,
  });
  return new Response(JSON.stringify({ error: 'Payment Required' }), {
    status: 402,
    headers: { 'PAYMENT-REQUIRED': encodeX402Header(challenge) },
  });
}

test('executeX402Fetch happy path settles on-chain and unlocks HTTP 200 payload', async () => {
  const agentKp = Keypair.random();
  const merchantPub = Keypair.random().publicKey();
  const fakeTxHash = 'a'.repeat(64);
  let calls = 0;

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_url, init) => {
    calls++;
    if (calls === 1) {
      return makeChallengeResponse(5_000_000n, merchantPub, 'mkt_brief');
    }
    const headers = init?.headers as Record<string, string>;
    assert.ok(headers['PAYMENT-SIGNATURE']);
    return new Response(JSON.stringify({ ok: true, report: 'brief' }), {
      status: 200,
      headers: {
        'PAYMENT-RESPONSE': encodeX402Header({
          success: true,
          txHash: fakeTxHash,
          network: 'stellar:testnet',
          payer: agentKp.publicKey(),
          verifiedLedger: 12345,
        }),
      },
    });
  }) as typeof fetch;

  const mockClient = {
    contractId: 'CCREPM2AGIH4OQJQS2P2NGKPFR6HHR2ML7ILKLHAXJOA6U5EUTFQ4DB3',
    publicKeyFromSecret: () => agentKp.publicKey(),
    executePayment: async () => ({
      txHash: fakeTxHash,
      ledger: 12345,
      result: {
        active: true,
        expired: false,
        perTxLimit: 20_000_000n,
        windowLimit: 50_000_000n,
        windowSpent: 5_000_000n,
        windowRemaining: 45_000_000n,
        windowResetsAt: 999999,
        txCount: 1,
        lifetimeSpent: 5_000_000n,
      },
    }),
  } as unknown as AgentGuardClient;

  try {
    const trace = await executeX402Fetch({
      url: 'http://127.0.0.1:4020/x402/test',
      vaultClient: mockClient,
      agentSecret: agentKp.secret(),
    });
    assert.equal(trace.settled, true);
    assert.equal(trace.httpChallengeStatus, 402);
    assert.equal(trace.httpFinalStatus, 200);
    assert.equal(trace.settlement?.txHash, fakeTxHash);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('executeX402Fetch returns #8 ExceedsPerTxLimit rejection without retrying server', async () => {
  const agentKp = Keypair.random();
  const merchantPub = Keypair.random().publicKey();
  let calls = 0;

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls++;
    return makeChallengeResponse(35_000_000n, merchantPub, 'drain_tx');
  }) as typeof fetch;

  const mockClient = {
    contractId: 'CCREPM2AGIH4OQJQS2P2NGKPFR6HHR2ML7ILKLHAXJOA6U5EUTFQ4DB3',
    publicKeyFromSecret: () => agentKp.publicKey(),
    executePayment: async () => {
      throw new VaultContractError(8);
    },
  } as unknown as AgentGuardClient;

  try {
    const trace = await executeX402Fetch({
      url: 'http://127.0.0.1:4020/x402/attack/over-limit',
      vaultClient: mockClient,
      agentSecret: agentKp.secret(),
    });
    assert.equal(trace.settled, false);
    assert.equal(trace.rejection?.code, 8);
    assert.equal(trace.rejection?.errorName, 'ExceedsPerTxLimit');
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('executeX402Fetch returns #10 MerchantNotAllowed rejection without retrying server', async () => {
  const agentKp = Keypair.random();
  const roguePub = Keypair.random().publicKey();
  let calls = 0;

  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    calls++;
    return makeChallengeResponse(5_000_000n, roguePub, 'rogue_ex');
  }) as typeof fetch;

  const mockClient = {
    contractId: 'CCREPM2AGIH4OQJQS2P2NGKPFR6HHR2ML7ILKLHAXJOA6U5EUTFQ4DB3',
    publicKeyFromSecret: () => agentKp.publicKey(),
    executePayment: async () => {
      throw new VaultContractError(10);
    },
  } as unknown as AgentGuardClient;

  try {
    const trace = await executeX402Fetch({
      url: 'http://127.0.0.1:4020/x402/attack/rogue-merchant',
      vaultClient: mockClient,
      agentSecret: agentKp.secret(),
    });
    assert.equal(trace.settled, false);
    assert.equal(trace.rejection?.code, 10);
    assert.equal(trace.rejection?.errorName, 'MerchantNotAllowed');
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('executeX402Fetch throws if server does not issue HTTP 402', async () => {
  const agentKp = Keypair.random();
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('OK', { status: 200 })) as typeof fetch;

  const mockClient = {
    contractId: 'CCREPM2AGIH4OQJQS2P2NGKPFR6HHR2ML7ILKLHAXJOA6U5EUTFQ4DB3',
  } as unknown as AgentGuardClient;

  try {
    await assert.rejects(
      () =>
        executeX402Fetch({
          url: 'http://127.0.0.1:4020/x402/open',
          vaultClient: mockClient,
          agentSecret: agentKp.secret(),
        }),
      /Expected HTTP 402 Payment Required/,
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('executeX402Fetch rejects HTTP 402 response missing PAYMENT-REQUIRED header', async () => {
  const agentKp = Keypair.random();
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response('Pay', { status: 402 })) as typeof fetch;

  const mockClient = {
    contractId: 'CCREPM2AGIH4OQJQS2P2NGKPFR6HHR2ML7ILKLHAXJOA6U5EUTFQ4DB3',
  } as unknown as AgentGuardClient;

  try {
    await assert.rejects(
      () =>
        executeX402Fetch({
          url: 'http://127.0.0.1:4020/x402/bad',
          vaultClient: mockClient,
          agentSecret: agentKp.secret(),
        }),
      /missing PAYMENT-REQUIRED header/,
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});
