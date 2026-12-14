import fs from 'node:fs';
import path from 'node:path';
import { spawn, execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const envPath = path.join(rootDir, '.env');
const manifestPath = path.join(rootDir, 'deployment.testnet.json');

function hasConfiguredEnv() {
  if (!fs.existsSync(envPath)) return false;
  const content = fs.readFileSync(envPath, 'utf8');
  const getVal = (k) => {
    const match = new RegExp(`^${k}=(.*)$`, 'm').exec(content);
    return match ? match[1].replace(/^["']|["']$/g, '').trim() : '';
  };
  return Boolean(
    getVal('AGENTGUARD_CONTRACT_ID') &&
      getVal('OWNER_SECRET_KEY') &&
      getVal('AGENT_SECRET_KEY'),
  );
}

function ensureBuiltPackages() {
  const sdkDist = path.join(rootDir, 'packages', 'sdk', 'dist', 'index.js');
  if (!fs.existsSync(sdkDist)) {
    console.log('[AgentGuard Demo] Building workspace TypeScript packages...');
    execSync('npm run build', { cwd: rootDir, stdio: 'inherit' });
  }
}

async function provisionEnvIfMissing() {
  if (hasConfiguredEnv()) {
    console.log('[AgentGuard Demo] Found existing .env configuration.');
    return;
  }

  console.log(
    '[AgentGuard Demo] No .env found — provisioning 4 Testnet accounts & deploying a fresh AgentGuardVault...',
  );

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const { bootstrapFreshTestnetVault } = await import(
    new URL('../packages/sdk/dist/index.js', import.meta.url).href
  );

  const res = await bootstrapFreshTestnetVault({
    wasmHash: manifest.wasmHash,
    rpcUrl: manifest.rpcUrl,
    xlmSacId: manifest.xlmSacId,
    networkPassphrase: manifest.networkPassphrase,
  });

  const envText = [
    `STELLAR_NETWORK=testnet`,
    `STELLAR_RPC_URL=${manifest.rpcUrl}`,
    `STELLAR_NETWORK_PASSPHRASE="${manifest.networkPassphrase}"`,
    `AGENTGUARD_CONTRACT_ID=${res.contractId}`,
    `AGENTGUARD_WASM_HASH=${manifest.wasmHash}`,
    `XLM_SAC_ID=${manifest.xlmSacId}`,
    `OWNER_PUBLIC_KEY=${res.owner.publicKey()}`,
    `OWNER_SECRET_KEY=${res.owner.secret()}`,
    `AGENT_PUBLIC_KEY=${res.agent.publicKey()}`,
    `AGENT_SECRET_KEY=${res.agent.secret()}`,
    `AGENT2_PUBLIC_KEY=${res.agent2.publicKey()}`,
    `AGENT2_SECRET_KEY=${res.agent2.secret()}`,
    `MERCHANT_PUBLIC_KEY=${res.merchant.publicKey()}`,
    `MERCHANT_SECRET_KEY=${res.merchant.secret()}`,
    `ROGUE_PUBLIC_KEY=${res.rogue.publicKey()}`,
    `ROGUE_SECRET_KEY=${res.rogue.secret()}`,
    '',
  ].join('\n');

  fs.writeFileSync(envPath, envText, 'utf8');
  console.log(`[AgentGuard Demo] Deployed fresh vault ${res.contractId} and saved .env!`);
}

async function main() {
  ensureBuiltPackages();
  await provisionEnvIfMissing();

  console.log('[AgentGuard Demo] Starting x402 API server (:4020) and Mission Control UI (:5173)...');
  const child =
    process.platform === 'win32'
      ? spawn('cmd.exe', ['/d', '/s', '/c', 'npm run dev'], {
          cwd: rootDir,
          stdio: 'inherit',
        })
      : spawn('npm', ['run', 'dev'], {
          cwd: rootDir,
          stdio: 'inherit',
        });

  child.on('exit', (code) => {
    process.exit(code ?? 0);
  });

  const forwardSignal = (sig) => {
    if (!child.killed) child.kill(sig);
  };
  process.on('SIGINT', () => forwardSignal('SIGINT'));
  process.on('SIGTERM', () => forwardSignal('SIGTERM'));
}

main().catch((err) => {
  console.error('[AgentGuard Demo] Failed:', err);
  process.exit(1);
});
