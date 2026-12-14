import fs from 'node:fs';
import path from 'node:path';
import dotenv from 'dotenv';

export interface AgentGuardConfig {
  port: number;
  rpcUrl: string;
  networkPassphrase: string;
  explorerBase: string;
  contractId: string;
  wasmHash: string;
  xlmSacId: string;
  ownerPublicKey: string;
  ownerSecretKey: string;
  agentPublicKey: string;
  agentSecretKey: string;
  agent2PublicKey?: string;
  agent2SecretKey?: string;
  merchantPublicKey: string;
  roguePublicKey: string;
}

export function loadConfig(): AgentGuardConfig {
  const candidates = [
    path.resolve(process.cwd(), '.env'),
    path.resolve(import.meta.dirname, '../../../.env'),
    path.resolve(import.meta.dirname, '../../.env'),
  ];

  for (const envPath of candidates) {
    if (fs.existsSync(envPath)) {
      dotenv.config({ path: envPath, override: false });
      break;
    }
  }

  const required = (key: string): string => {
    const val = process.env[key]?.trim();
    if (!val) {
      throw new Error(`Missing required environment variable: ${key}. Run "npm run demo" first.`);
    }
    return val;
  };

  return {
    port: Number(process.env.PORT ?? 4020),
    rpcUrl: process.env.STELLAR_RPC_URL?.trim() || 'https://soroban-testnet.stellar.org',
    networkPassphrase:
      process.env.STELLAR_NETWORK_PASSPHRASE?.trim() || 'Test SDF Network ; September 2015',
    explorerBase: 'https://stellar.expert/explorer/testnet',
    contractId: required('AGENTGUARD_CONTRACT_ID'),
    wasmHash:
      process.env.AGENTGUARD_WASM_HASH?.trim() ||
      '18870d2089452817da9018da2b5e3d61d03f87437ef0a48de7bde628a171ac6c',
    xlmSacId:
      process.env.XLM_SAC_ID?.trim() ||
      'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
    ownerPublicKey: required('OWNER_PUBLIC_KEY'),
    ownerSecretKey: required('OWNER_SECRET_KEY'),
    agentPublicKey: required('AGENT_PUBLIC_KEY'),
    agentSecretKey: required('AGENT_SECRET_KEY'),
    agent2PublicKey: process.env.AGENT2_PUBLIC_KEY?.trim() || undefined,
    agent2SecretKey: process.env.AGENT2_SECRET_KEY?.trim() || undefined,
    merchantPublicKey: required('MERCHANT_PUBLIC_KEY'),
    roguePublicKey: required('ROGUE_PUBLIC_KEY'),
  };
}
