#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';
import {
  AgentGuardClient,
  executeX402Fetch,
  fetchVaultEvents,
  stroopsToXlm,
} from '@agentguard/sdk';

function loadEnv() {
  const candidates = [
    path.resolve(process.cwd(), '.env'),
    path.resolve(import.meta.dirname, '../../../.env'),
    path.resolve(import.meta.dirname, '../../.env'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      dotenv.config({ path: p, override: false });
      break;
    }
  }
}

function need(key: string): string {
  const val = process.env[key]?.trim();
  if (!val) {
    throw new Error(`Missing ${key} in .env. Run "npm run demo" first.`);
  }
  return val;
}

async function main() {
  loadEnv();

  const [, , cmd, arg] = process.argv;
  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log(`AgentGuard CLI (Stellar Testnet x402 Checkout)

Usage:
  agentguard status                        Show on-chain vault state, limits & rolling budget
  agentguard pay <x402-url>                Pay an x402 v2 HTTP 402 resource via AgentGuardVault
  agentguard attack <over-limit|rogue-merchant>
                                           Run simulated prompt-injection drain against local server
  agentguard audit                         Print recent decoded Soroban RPC getEvents records
`);
    return;
  }

  const rpcUrl = process.env.STELLAR_RPC_URL?.trim() || 'https://soroban-testnet.stellar.org';
  const networkPassphrase =
    process.env.STELLAR_NETWORK_PASSPHRASE?.trim() || 'Test SDF Network ; September 2015';
  const contractId = need('AGENTGUARD_CONTRACT_ID');
  const xlmSacId =
    process.env.XLM_SAC_ID?.trim() ||
    'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
  const ownerPub = need('OWNER_PUBLIC_KEY');
  const agentPub = need('AGENT_PUBLIC_KEY');
  const agentSecret = need('AGENT_SECRET_KEY');
  const serverBase = `http://127.0.0.1:${process.env.PORT ?? 4020}`;

  const client = new AgentGuardClient({
    rpcUrl,
    contractId,
    networkPassphrase,
    readOnlyAccount: ownerPub,
  });

  if (cmd === 'status') {
    const [summary, policy, budget, balance] = await Promise.all([
      client.getSummary(),
      client.getPolicy(agentPub),
      client.getBudgetStatus(agentPub),
      client.getVaultBalance(xlmSacId),
    ]);
    console.log('=== AgentGuard Vault Status (Stellar Testnet) ===');
    console.log(`Contract ID   : ${contractId}`);
    console.log(`Owner         : ${summary.owner}`);
    console.log(`Global Pause  : ${summary.paused ? 'PAUSED' : 'ACTIVE'}`);
    console.log(`Vault Balance : ${stroopsToXlm(balance)} XLM`);
    console.log(`Agent Key     : ${agentPub} (${policy.label}, active=${policy.active})`);
    console.log(`Per-Tx Cap    : ${stroopsToXlm(policy.perTxLimit)} XLM`);
    console.log(
      `Window Cap    : ${stroopsToXlm(budget.windowSpent)} / ${stroopsToXlm(policy.windowLimit)} XLM (${stroopsToXlm(budget.windowRemaining)} XLM left)`,
    );
    console.log(`Allowlist     : ${policy.allowAnyMerchant ? 'ANY' : policy.allowedMerchants.join(', ')}`);
    console.log(`Total Paid Tx : ${summary.totalPayments}`);
    return;
  }

  if (cmd === 'pay' || cmd === 'attack') {
    let targetUrl = arg;
    if (cmd === 'attack') {
      if (arg === 'over-limit') {
        targetUrl = `${serverBase}/x402/attack/over-limit`;
      } else if (arg === 'rogue-merchant') {
        targetUrl = `${serverBase}/x402/attack/rogue-merchant`;
      } else {
        throw new Error('Specify "over-limit" or "rogue-merchant"');
      }
    }
    if (!targetUrl) {
      throw new Error('Missing <x402-url>');
    }

    console.log(`-> Requesting ${targetUrl}`);
    const trace = await executeX402Fetch({
      url: targetUrl,
      vaultClient: client,
      agentSecret,
    });

    const accept = trace.challenge.accepts[0];
    console.log(
      `<- HTTP ${trace.httpChallengeStatus} PAYMENT-REQUIRED: ${stroopsToXlm(accept.amount)} XLM to ${accept.payTo} (${accept.extra?.resourceTag ?? ''})`,
    );

    if (!trace.settled) {
      console.error(
        `[BLOCKED ON-CHAIN] Error(Contract, #${trace.rejection?.code}) ${trace.rejection?.errorName}`,
      );
      console.error(`Detail: ${trace.rejection?.detail}`);
      process.exitCode = 2;
      return;
    }

    console.log(`[SETTLED ON TESTNET] txHash=${trace.settlement?.txHash}`);
    console.log(`Explorer : ${trace.settlement?.explorerUrl}`);
    console.log(
      `Budget   : ${stroopsToXlm(trace.settlement!.budgetAfter.windowSpent)} / ${stroopsToXlm(trace.settlement!.budgetAfter.windowLimit)} XLM used`,
    );
    console.log(`HTTP ${trace.httpFinalStatus} Response Payload:`);
    console.log(JSON.stringify(trace.data, null, 2));
    return;
  }

  if (cmd === 'audit') {
    const events = await fetchVaultEvents({
      rpcUrl,
      contractId,
      limit: 15,
    });
    console.log(`=== Last ${events.length} On-Chain Events for ${contractId} ===`);
    for (const ev of events) {
      console.log(
        `[Ledger ${ev.ledger}] ${ev.eventType} | tx=${ev.txHash} | data=${JSON.stringify(ev.data)}`,
      );
    }
    return;
  }

  throw new Error(`Unknown command "${cmd}". Run "agentguard --help".`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
