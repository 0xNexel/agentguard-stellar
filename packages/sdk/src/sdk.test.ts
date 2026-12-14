import assert from 'node:assert/strict';
import test from 'node:test';
import {
  VAULT_ERROR_MAP,
  parseVaultError,
  stroopsToXlm,
  xlmToStroops,
} from './types.js';
import {
  createPaymentRequiredPayload,
  decodeX402Header,
  encodeX402Header,
} from './x402.js';

test('stroopsToXlm and xlmToStroops round-trip cleanly', () => {
  assert.equal(stroopsToXlm(5_000_000n), '0.5');
  assert.equal(stroopsToXlm(20_000_000n), '2');
  assert.equal(stroopsToXlm(12_345_678n), '1.2345678');
  assert.equal(xlmToStroops('0.5'), 5_000_000n);
  assert.equal(xlmToStroops(2), 20_000_000n);
  assert.equal(xlmToStroops('1.25'), 12_500_000n);
});

test('parseVaultError maps Soroban Error(Contract, #N) codes', () => {
  assert.equal(Object.keys(VAULT_ERROR_MAP).length, 14);

  const overLimit = parseVaultError('transaction simulation failed: HostError: Error(Contract, #8)');
  assert.ok(overLimit);
  assert.equal(overLimit.code, 8);
  assert.equal(overLimit.errorName, 'ExceedsPerTxLimit');

  const rogue = parseVaultError('HostError: Error(Contract, #10)');
  assert.ok(rogue);
  assert.equal(rogue.code, 10);
  assert.equal(rogue.errorName, 'MerchantNotAllowed');

  const paused = parseVaultError('Error(Contract, #3)');
  assert.ok(paused);
  assert.equal(paused.code, 3);
  assert.equal(paused.errorName, 'VaultPaused');

  assert.equal(parseVaultError(new Error('unrelated network error')), null);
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
