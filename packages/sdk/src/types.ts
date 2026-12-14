/**
 * Mapping of Soroban AgentGuardVault #[contracterror] codes (1..14).
 */
export const VAULT_ERROR_MAP: Record<number, { name: string; message: string }> = {
  1: { name: 'AlreadyInitialized', message: 'Vault has already been initialized.' },
  2: { name: 'NotInitialized', message: 'Vault has not been initialized yet.' },
  3: { name: 'VaultPaused', message: 'Global vault kill-switch is active (all agent payments paused).' },
  4: { name: 'AgentNotFound', message: 'No policy configured for this agent address.' },
  5: { name: 'AgentInactive', message: 'Agent key is frozen by owner kill-switch.' },
  6: { name: 'SessionExpired', message: 'Agent session expiry timestamp has passed.' },
  7: { name: 'InvalidAmount', message: 'Payment or deposit amount must be strictly positive.' },
  8: { name: 'ExceedsPerTxLimit', message: 'Requested payment exceeds the agent per-transaction limit.' },
  9: { name: 'ExceedsWindowLimit', message: 'Requested payment would exceed the rolling window spending cap.' },
  10: { name: 'MerchantNotAllowed', message: 'Recipient merchant is not in this agent allowlist.' },
  11: { name: 'AssetNotAllowed', message: 'Payment asset SAC is not approved in the agent policy.' },
  12: { name: 'InvalidPolicy', message: 'Policy failed validation (limits, window, or assets invalid).' },
  13: { name: 'InsufficientVaultBalance', message: 'Vault balance is too low to settle this payment.' },
  14: { name: 'DuplicateMemoNonce', message: 'Payment ID was already used (replay protection triggered).' },
};

export const STROOPS_PER_XLM = 10_000_000n;

export function stroopsToXlm(stroops: bigint | string | number): string {
  const val = typeof stroops === 'bigint' ? stroops : BigInt(stroops);
  const sign = val < 0n ? '-' : '';
  const abs = val < 0n ? -val : val;
  const whole = abs / STROOPS_PER_XLM;
  const frac = (abs % STROOPS_PER_XLM).toString().padStart(7, '0');
  return `${sign}${whole}.${frac}`.replace(/(\.\d*?[1-9])0+$/, '$1').replace(/\.0+$/, '');
}

export function xlmToStroops(xlm: number | string): bigint {
  const str = String(xlm).trim();
  const match = /^(-?\d+)(?:\.(\d+))?$/.exec(str);
  if (!match) {
    throw new Error(`Invalid XLM amount: ${xlm}`);
  }
  const whole = BigInt(match[1]);
  const fracRaw = (match[2] ?? '').slice(0, 7).padEnd(7, '0');
  const frac = BigInt(fracRaw);
  return whole < 0n ? whole * STROOPS_PER_XLM - frac : whole * STROOPS_PER_XLM + frac;
}

export interface AgentPolicy {
  perTxLimit: bigint;
  windowLimit: bigint;
  windowSeconds: number;
  expiresAt: number;
  allowedMerchants: string[];
  allowAnyMerchant: boolean;
  allowedAssets: string[];
  active: boolean;
  label: string;
}

export interface VaultSummary {
  owner: string;
  paused: boolean;
  totalPayments: number;
}

export interface BudgetStatus {
  active: boolean;
  expired: boolean;
  perTxLimit: bigint;
  windowLimit: bigint;
  windowSpent: bigint;
  windowRemaining: bigint;
  windowResetsAt: number;
  txCount: number;
  lifetimeSpent: bigint;
}

export class VaultContractError extends Error {
  public readonly code: number;
  public readonly errorName: string;
  public readonly detail: string;

  constructor(code: number, detail?: string) {
    const known = VAULT_ERROR_MAP[code];
    const errorName = known?.name ?? `ContractError#${code}`;
    const msg = known?.message ?? detail ?? `Contract rejected call with code #${code}`;
    super(`Error(Contract, #${code}) ${errorName}: ${msg}`);
    this.name = 'VaultContractError';
    this.code = code;
    this.errorName = errorName;
    this.detail = msg;
  }
}

/**
 * Extracts Soroban Contract Error code `#N` from simulation/RPC diagnostic messages.
 */
export function parseVaultError(rawError: unknown): VaultContractError | null {
  const text = rawError instanceof Error ? rawError.message : String(rawError);
  const match = /Error\(Contract,\s*#(\d+)\)/.exec(text);
  if (!match) return null;
  const code = Number(match[1]);
  return new VaultContractError(code, text);
}

export interface X402PaymentAccept {
  scheme: 'exact';
  network: 'stellar:testnet' | 'stellar:pubnet';
  asset: string;
  amount: string;
  payTo: string;
  maxTimeoutSeconds: number;
  extra?: {
    resourceTag?: string;
    description?: string;
  };
}

export interface X402PaymentRequired {
  x402Version: 2;
  resource: {
    url: string;
    description: string;
    mimeType: string;
  };
  accepts: X402PaymentAccept[];
}

export interface X402PaymentSignature {
  x402Version: 2;
  scheme: 'exact';
  network: 'stellar:testnet' | 'stellar:pubnet';
  payload: {
    txHash: string;
    contractId: string;
    agent: string;
    paymentIdHex: string;
    asset: string;
    payTo: string;
    amount: string;
  };
}

export interface X402PaymentResponse {
  success: boolean;
  txHash: string;
  network: string;
  payer: string;
  verifiedLedger: number;
}

export interface VaultEventRecord {
  id: string;
  ledger: number;
  timestamp: string;
  txHash: string;
  eventType: string;
  topics: unknown[];
  data: Record<string, unknown> | unknown;
  explorerUrl: string;
}
