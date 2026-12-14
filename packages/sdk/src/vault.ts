import crypto from 'node:crypto';
import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  MuxedAccount,
  Networks,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from '@stellar/stellar-sdk';
import {
  VaultContractError,
  parseVaultError,
  type AgentPolicy,
  type BudgetStatus,
  type VaultSummary,
} from './types.js';

export interface AgentGuardClientConfig {
  rpcUrl: string;
  contractId: string;
  networkPassphrase?: string;
  readOnlyAccount?: string;
}

function encodePolicyScVal(policy: AgentPolicy): xdr.ScVal {
  // Soroban contracttype structs serialize as ScMap sorted ASCII-alphabetically by field name
  const entries = [
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('active'),
      val: nativeToScVal(policy.active, { type: 'bool' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('allow_any_merchant'),
      val: nativeToScVal(policy.allowAnyMerchant, { type: 'bool' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('allowed_assets'),
      val: xdr.ScVal.scvVec(policy.allowedAssets.map((a) => Address.fromString(a).toScVal())),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('allowed_merchants'),
      val: xdr.ScVal.scvVec(policy.allowedMerchants.map((m) => Address.fromString(m).toScVal())),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('expires_at'),
      val: nativeToScVal(BigInt(policy.expiresAt), { type: 'u64' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('label'),
      val: xdr.ScVal.scvSymbol(policy.label || 'agent'),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('per_tx_limit'),
      val: nativeToScVal(policy.perTxLimit, { type: 'i128' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('window_limit'),
      val: nativeToScVal(policy.windowLimit, { type: 'i128' }),
    }),
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('window_seconds'),
      val: nativeToScVal(BigInt(policy.windowSeconds), { type: 'u64' }),
    }),
  ];
  return xdr.ScVal.scvMap(entries);
}

function decodePolicy(raw: Record<string, unknown>): AgentPolicy {
  return {
    perTxLimit: BigInt(raw.per_tx_limit as string | number | bigint),
    windowLimit: BigInt(raw.window_limit as string | number | bigint),
    windowSeconds: Number(raw.window_seconds),
    expiresAt: Number(raw.expires_at),
    allowedMerchants: (raw.allowed_merchants as string[]) ?? [],
    allowAnyMerchant: Boolean(raw.allow_any_merchant),
    allowedAssets: (raw.allowed_assets as string[]) ?? [],
    active: Boolean(raw.active),
    label: String(raw.label ?? ''),
  };
}

function decodeBudgetStatus(raw: Record<string, unknown>): BudgetStatus {
  return {
    active: Boolean(raw.active),
    expired: Boolean(raw.expired),
    perTxLimit: BigInt(raw.per_tx_limit as string | number | bigint),
    windowLimit: BigInt(raw.window_limit as string | number | bigint),
    windowSpent: BigInt(raw.window_spent as string | number | bigint),
    windowRemaining: BigInt(raw.window_remaining as string | number | bigint),
    windowResetsAt: Number(raw.window_resets_at),
    txCount: Number(raw.tx_count),
    lifetimeSpent: BigInt(raw.lifetime_spent as string | number | bigint),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class AgentGuardClient {
  public readonly rpcUrl: string;
  public readonly contractId: string;
  public readonly networkPassphrase: string;
  public readonly server: rpc.Server;
  private readonly contract: Contract;
  private readonly defaultSourceAccount?: string;

  constructor(config: AgentGuardClientConfig) {
    this.rpcUrl = config.rpcUrl;
    this.contractId = config.contractId;
    this.networkPassphrase = config.networkPassphrase ?? Networks.TESTNET;
    this.server = new rpc.Server(this.rpcUrl);
    this.contract = new Contract(this.contractId);
    this.defaultSourceAccount = config.readOnlyAccount;
  }

  public publicKeyFromSecret(secret: string): string {
    return Keypair.fromSecret(secret).publicKey();
  }

  public async getNativeBalanceStroops(accountId: string): Promise<bigint> {
    return this.getVaultBalance(
      process.env.XLM_SAC_ID ?? 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
      accountId,
    );
  }

  private async simulateRead<T>(
    method: string,
    args: xdr.ScVal[],
    sourcePublicKey?: string,
  ): Promise<T> {
    const sourcePub = sourcePublicKey ?? this.defaultSourceAccount;
    if (!sourcePub) {
      throw new Error(`readOnlyAccount is required to simulate ${method}`);
    }
    const account = await this.server.getAccount(sourcePub);
    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(this.contract.call(method, ...args))
      .setTimeout(30)
      .build();

    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      const parsed = parseVaultError(sim.error);
      if (parsed) throw parsed;
      throw new Error(`Simulation failed for ${method}: ${sim.error}`);
    }
    if (!sim.result) {
      throw new Error(`Simulation for ${method} returned no result`);
    }
    return scValToNative(sim.result.retval) as T;
  }

  private async invokeWrite<T>(
    signerSecret: string,
    method: string,
    args: xdr.ScVal[],
  ): Promise<{ txHash: string; ledger: number; result: T }> {
    const kp = Keypair.fromSecret(signerSecret);
    const account = await this.server.getAccount(kp.publicKey());

    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: this.networkPassphrase,
    })
      .addOperation(this.contract.call(method, ...args))
      .setTimeout(60)
      .build();

    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) {
      const parsed = parseVaultError(sim.error);
      if (parsed) throw parsed;
      throw new Error(`Transaction simulation failed for ${method}: ${sim.error}`);
    }

    const assembled = rpc.assembleTransaction(tx, sim).build();
    assembled.sign(kp);

    const sendResp = await this.server.sendTransaction(assembled);
    if (sendResp.status === 'ERROR') {
      const parsed = parseVaultError(JSON.stringify(sendResp.errorResult ?? sendResp));
      if (parsed) throw parsed;
      throw new Error(`sendTransaction rejected for ${method}: ${JSON.stringify(sendResp)}`);
    }

    return this.waitForTxResult<T>(sendResp.hash);
  }

  private async waitForTxResult<T>(
    txHash: string,
  ): Promise<{ txHash: string; ledger: number; result: T }> {
    for (let i = 0; i < 40; i++) {
      const txResp = await this.server.getTransaction(txHash);
      if (txResp.status === 'SUCCESS') {
        const retval = txResp.returnValue ? (scValToNative(txResp.returnValue) as T) : (undefined as T);
        return {
          txHash,
          ledger: txResp.ledger,
          result: retval,
        };
      }
      if (txResp.status === 'FAILED') {
        const parsed = parseVaultError(JSON.stringify(txResp));
        if (parsed) throw parsed;
        throw new Error(`Transaction ${txHash} failed on-chain`);
      }
      await sleep(1000);
    }
    throw new Error(`Timed out waiting for transaction ${txHash}`);
  }

  // ---- Read-only queries ----

  public async getSummary(sourcePublic?: string): Promise<VaultSummary> {
    const raw = await this.simulateRead<Record<string, unknown>>('get_summary', [], sourcePublic);
    return {
      owner: String(raw.owner),
      paused: Boolean(raw.paused),
      totalPayments: Number(raw.total_payments),
    };
  }

  public async getPolicy(agentAddress: string, sourcePublic?: string): Promise<AgentPolicy> {
    const raw = await this.simulateRead<Record<string, unknown>>(
      'get_policy',
      [Address.fromString(agentAddress).toScVal()],
      sourcePublic,
    );
    return decodePolicy(raw);
  }

  public async getBudgetStatus(agentAddress: string, sourcePublic?: string): Promise<BudgetStatus> {
    const raw = await this.simulateRead<Record<string, unknown>>(
      'get_budget_status',
      [Address.fromString(agentAddress).toScVal()],
      sourcePublic,
    );
    return decodeBudgetStatus(raw);
  }

  public async getVaultBalance(assetId: string, accountOverride?: string): Promise<bigint> {
    if (accountOverride) {
      const sac = new Contract(assetId);
      const sourcePub = this.defaultSourceAccount ?? accountOverride;
      const account = await this.server.getAccount(sourcePub);
      const tx = new TransactionBuilder(account, {
        fee: BASE_FEE,
        networkPassphrase: this.networkPassphrase,
      })
        .addOperation(sac.call('balance', Address.fromString(accountOverride).toScVal()))
        .setTimeout(30)
        .build();
      const sim = await this.server.simulateTransaction(tx);
      if (rpc.Api.isSimulationError(sim) || !sim.result) {
        return 0n;
      }
      return BigInt(scValToNative(sim.result.retval) as string | number | bigint);
    }

    const raw = await this.simulateRead<string | number | bigint>('get_vault_balance', [
      Address.fromString(assetId).toScVal(),
    ]);
    return BigInt(raw);
  }

  public async getTotalVolume(assetId: string, sourcePublic?: string): Promise<bigint> {
    const raw = await this.simulateRead<string | number | bigint>(
      'get_total_volume',
      [Address.fromString(assetId).toScVal()],
      sourcePublic,
    );
    return BigInt(raw);
  }

  public async checkPayment(params: {
    agent: string;
    asset: string;
    merchant: string;
    amount: bigint;
  }): Promise<BudgetStatus> {
    const raw = await this.simulateRead<Record<string, unknown>>(
      'check_payment',
      [
        Address.fromString(params.agent).toScVal(),
        Address.fromString(params.asset).toScVal(),
        Address.fromString(params.merchant).toScVal(),
        nativeToScVal(params.amount, { type: 'i128' }),
      ],
      params.agent,
    );
    return decodeBudgetStatus(raw);
  }

  // ---- Write invocations ----

  public async initialize(ownerSecret: string): Promise<{ txHash: string; ledger: number }> {
    const ownerPub = this.publicKeyFromSecret(ownerSecret);
    return this.invokeWrite(ownerSecret, 'initialize', [Address.fromString(ownerPub).toScVal()]);
  }

  public async deposit(params: {
    fromSecret: string;
    asset: string;
    amount: bigint;
    departmentMemo?: number;
  }): Promise<{ txHash: string; ledger: number; result: bigint }> {
    const fromPub = this.publicKeyFromSecret(params.fromSecret);
    const out = await this.invokeWrite<string | number | bigint>(params.fromSecret, 'deposit', [
      Address.fromString(fromPub).toScVal(),
      Address.fromString(params.asset).toScVal(),
      nativeToScVal(params.amount, { type: 'i128' }),
      nativeToScVal(BigInt(params.departmentMemo ?? 101), { type: 'u64' }),
    ]);
    return { ...out, result: BigInt(out.result) };
  }

  public async setPolicy(params: {
    ownerSecret: string;
    agent: string;
    policy: AgentPolicy;
  }): Promise<{ txHash: string; ledger: number }> {
    return this.invokeWrite(params.ownerSecret, 'set_policy', [
      Address.fromString(params.agent).toScVal(),
      encodePolicyScVal(params.policy),
    ]);
  }

  public async setAgentActive(params: {
    ownerSecret: string;
    agent: string;
    active: boolean;
  }): Promise<{ txHash: string; ledger: number }> {
    return this.invokeWrite(params.ownerSecret, 'set_agent_active', [
      Address.fromString(params.agent).toScVal(),
      nativeToScVal(params.active, { type: 'bool' }),
    ]);
  }

  public async setPaused(params: {
    ownerSecret: string;
    paused: boolean;
  }): Promise<{ txHash: string; ledger: number }> {
    return this.invokeWrite(params.ownerSecret, 'set_paused', [
      nativeToScVal(params.paused, { type: 'bool' }),
    ]);
  }

  public async executePayment(params: {
    agentSecret: string;
    asset: string;
    merchant: string;
    amount: bigint;
    paymentId?: Buffer | Uint8Array;
    resourceTag?: string;
  }): Promise<{ txHash: string; ledger: number; result: BudgetStatus }> {
    const agentPub = this.publicKeyFromSecret(params.agentSecret);
    const pidBytes = params.paymentId ? Buffer.from(params.paymentId) : crypto.randomBytes(32);
    const out = await this.invokeWrite<Record<string, unknown>>(
      params.agentSecret,
      'execute_payment',
      [
        Address.fromString(agentPub).toScVal(),
        Address.fromString(params.asset).toScVal(),
        Address.fromString(params.merchant).toScVal(),
        nativeToScVal(params.amount, { type: 'i128' }),
        xdr.ScVal.scvBytes(pidBytes),
        xdr.ScVal.scvSymbol((params.resourceTag ?? 'x402_api').slice(0, 32)),
      ],
    );
    return {
      txHash: out.txHash,
      ledger: out.ledger,
      result: decodeBudgetStatus(out.result),
    };
  }

  public async withdraw(params: {
    ownerSecret: string;
    asset: string;
    toMuxedAddress: string;
    amount: bigint;
  }): Promise<{ txHash: string; ledger: number; result: bigint }> {
    const out = await this.invokeWrite<string | number | bigint>(
      params.ownerSecret,
      'withdraw',
      [
        Address.fromString(params.asset).toScVal(),
        Address.fromString(params.toMuxedAddress).toScVal(),
        nativeToScVal(params.amount, { type: 'i128' }),
      ],
    );
    return {
      txHash: out.txHash,
      ledger: out.ledger,
      result: BigInt(out.result),
    };
  }
}

export function buildMuxedAddress(
  basePublicKey: string,
  muxedId: bigint | number | string,
): string {
  const base = new Account(basePublicKey, '0');
  return new MuxedAccount(base, String(muxedId)).accountId();
}

export async function fundTestnetAccount(publicKey: string): Promise<void> {
  const res = await fetch(`https://friendbot.stellar.org/?addr=${encodeURIComponent(publicKey)}`);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Friendbot failed for ${publicKey} (${res.status}): ${text}`);
  }
}

/**
 * Pure-JS one-command bootstrapper: funds 4 fresh Testnet accounts, deploys a new
 * AgentGuardVault contract instance from the pre-uploaded WASM hash, initializes it,
 * deposits 25 XLM, and sets the default strict policy.
 */
export async function bootstrapFreshTestnetVault(options: {
  wasmHash: string;
  rpcUrl: string;
  xlmSacId: string;
  networkPassphrase?: string;
}) {
  const { wasmHash, rpcUrl, xlmSacId, networkPassphrase = Networks.TESTNET } = options;
  const server = new rpc.Server(rpcUrl);

  const owner = Keypair.random();
  const agent = Keypair.random();
  const agent2 = Keypair.random();
  const merchant = Keypair.random();
  const rogue = Keypair.random();

  await Promise.all([
    fundTestnetAccount(owner.publicKey()),
    fundTestnetAccount(agent.publicKey()),
    fundTestnetAccount(agent2.publicKey()),
    fundTestnetAccount(merchant.publicKey()),
    fundTestnetAccount(rogue.publicKey()),
  ]);

  const ownerAccount = await server.getAccount(owner.publicKey());
  const salt = crypto.randomBytes(32);

  const deployTx = new TransactionBuilder(ownerAccount, {
    fee: BASE_FEE,
    networkPassphrase,
  })
    .addOperation(
      Operation.createCustomContract({
        address: new Address(owner.publicKey()),
        wasmHash: Buffer.from(wasmHash, 'hex'),
        salt,
      }),
    )
    .setTimeout(60)
    .build();

  const sim = await server.simulateTransaction(deployTx);
  if (rpc.Api.isSimulationError(sim) || !sim.result) {
    throw new Error(`Contract deploy simulation failed: ${JSON.stringify(sim)}`);
  }

  const assembled = rpc.assembleTransaction(deployTx, sim).build();
  assembled.sign(owner);
  const sendResp = await server.sendTransaction(assembled);
  if (sendResp.status === 'ERROR') {
    throw new Error(`Contract deploy send failed: ${JSON.stringify(sendResp)}`);
  }

  let contractId = '';
  for (let i = 0; i < 40; i++) {
    const txResp = await server.getTransaction(sendResp.hash);
    if (txResp.status === 'SUCCESS' && txResp.returnValue) {
      contractId = Address.fromScVal(txResp.returnValue).toString();
      break;
    }
    if (txResp.status === 'FAILED') {
      throw new Error(`Contract deploy tx failed: ${sendResp.hash}`);
    }
    await sleep(1000);
  }
  if (!contractId) {
    throw new Error('Timed out waiting for deployed contract ID');
  }

  const client = new AgentGuardClient({
    rpcUrl,
    contractId,
    networkPassphrase,
    readOnlyAccount: owner.publicKey(),
  });

  await client.initialize(owner.secret());
  await client.deposit({
    fromSecret: owner.secret(),
    asset: xlmSacId,
    amount: 250_000_000n,
    departmentMemo: 101,
  });
  await client.setPolicy({
    ownerSecret: owner.secret(),
    agent: agent.publicKey(),
    policy: {
      perTxLimit: 20_000_000n,
      windowLimit: 50_000_000n,
      windowSeconds: 86_400,
      expiresAt: 0,
      allowedMerchants: [merchant.publicKey()],
      allowAnyMerchant: false,
      allowedAssets: [xlmSacId],
      active: true,
      label: 'x402_bot',
    },
  });

  await client.setPolicy({
    ownerSecret: owner.secret(),
    agent: agent2.publicKey(),
    policy: {
      perTxLimit: 10_000_000n,
      windowLimit: 30_000_000n,
      windowSeconds: 3_600,
      expiresAt: Math.floor(Date.now() / 1000) + 30 * 86_400,
      allowedMerchants: [merchant.publicKey()],
      allowAnyMerchant: false,
      allowedAssets: [xlmSacId],
      active: true,
      label: 'ops_bot',
    },
  });

  return {
    contractId,
    owner,
    agent,
    agent2,
    merchant,
    rogue,
  };
}

export { VaultContractError };
