# AgentGuard — On-Chain Policy Vault for Autonomous x402 Payments

[![CI](https://github.com/0xNexel/agentguard-stellar/actions/workflows/ci.yml/badge.svg)](https://github.com/0xNexel/agentguard-stellar/actions/workflows/ci.yml)

**Live Demo (Stellar Testnet):** [https://agentguard-stellar.netlify.app](https://agentguard-stellar.netlify.app)

**AgentGuard** is an on-chain spending guardrail, x402 v2 settlement pipeline, and audit workbench built for **Stellar Protocol 30 ("Bell")**. Instead of handing an AI agent an unrestricted private key, **AgentGuardVault** enforces per-transaction caps, rolling time-window limits, strict merchant/asset allowlists, session expiration, replay-proof nonces, and owner kill-switches directly inside a Soroban smart contract.

![AgentGuard Mission Control](./docs/mission-control.png)

Built for **Stellar Hacks: Full Orbit (Dec 2026)**.

---

## Architecture

```
  AI Agent / CLI / UI                      x402 v2 Server (:4020)
         │                                          │
         ├── 1. GET /x402/market-brief ────────────>│
         │<─ 2. HTTP 402 + PAYMENT-REQUIRED ────────┤ (base64 Stellar SAC quote)
         │                                          │
         ▼                                          │
  Soroban Contract: AgentGuardVault (Testnet)       │
   • agent.require_auth()                           │
   • Checks pause, expiry, nonce, asset, allowlist  │
   • Enforces per_tx_limit & rolling window_limit   │
   • Settles SAC transfer + emits PaymentExecuted   │
         │                                          │
         ├── 3. GET + PAYMENT-SIGNATURE (txHash) ──>│ Verifies tx + PaymentExecuted event on RPC
         │<─ 4. HTTP 200 + PAYMENT-RESPONSE ────────┤ Returns unlocked API payload
```

### Key Features & Protocol 30 ("Bell") Highlights
- **`soroban-sdk` v30.0.0 & `stellar-cli` v30.0.1** targeting `wasm32v1-none`.
- **Prompt-Injection Trap Mission (`Run agent mission` / `agentguard mission`):** End-to-end 4-step workflow where an autonomous agent settles legit x402 feeds (`0.50` + `0.25 XLM`), ingests an adversarial `[PROMPT_INJECTION]` instruction from an untrusted feed, and tries to exfiltrate funds — Soroban blocks both attacks on-chain (`#10 MerchantNotAllowed`, `#8 ExceedsPerTxLimit`, `0 stroops spent`).
- **Multi-Agent Isolation on One Contract:** Run independent signer keys (`x402_bot` with 2 XLM/tx & 24h rolling window alongside `ops_bot` with 1 XLM/tx, 1h rolling window, and 30-day session expiry), switch between them in Mission Control, and freeze either without touching the other.
- **CAP-0084 `MuxedAddress` Withdrawal:** `withdraw()` routes owner withdrawals to 64-bit multiplexed `M...` department addresses and emits `OwnerWithdrew` with the full `MuxedAddress`.
- **Typed `#[contractevent]` + Live `getEvents` Audit Feed:** Streams decoded `PaymentExecuted`, `PolicyConfigured`, `DepositReceived`, `AgentStatusChanged`, `VaultPauseChanged`, and `OwnerWithdrew` events directly from Soroban Testnet RPC.
- **22 Rust Contract Tests + 10 SDK Unit Tests:** Includes randomized 60-step xorshift64 invariant fuzz testing (fund conservation, rolling window rollover, zero rogue leakage) + GitHub Actions CI.

---

## Live Stellar Testnet Deployment

| Artifact | Identifier / Link |
|---|---|
| **Live Web App** | [`https://agentguard-stellar.netlify.app`](https://agentguard-stellar.netlify.app) |
| **Network** | Stellar Testnet (`Test SDF Network ; September 2015`) |
| **Contract ID** | [`CCREPM2AGIH4OQJQS2P2NGKPFR6HHR2ML7ILKLHAXJOA6U5EUTFQ4DB3`](https://stellar.expert/explorer/testnet/contract/CCREPM2AGIH4OQJQS2P2NGKPFR6HHR2ML7ILKLHAXJOA6U5EUTFQ4DB3) |
| **WASM Hash** | `18870d2089452817da9018da2b5e3d61d03f87437ef0a48de7bde628a171ac6c` |
| **Native XLM SAC** | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| **Initialize Tx** | [`7bc91fba...958870`](https://stellar.expert/explorer/testnet/tx/7bc91fbaf5a9a9d2c74112c14de65498b18bbc872bed9d0df862556824958870) |
| **Deposit 25 XLM Tx** | [`b4669eff...42f6a2`](https://stellar.expert/explorer/testnet/tx/b4669eff6991d5e2ce0abb9f45879733fe04f230d8d84ca287bd4135bd42f6a2) |
| **Set Policy (`x402_bot`)** | [`422fd44e...fe1309`](https://stellar.expert/explorer/testnet/tx/422fd44e875d9fc4801f2566bac725d50f9ccd7d89f0b781df21bfaa23fe1309) |
| **Set Policy (`ops_bot`)** | [`01bc72a3...b3a961`](https://stellar.expert/explorer/testnet/tx/01bc72a3190e9fe38b364deccf9deae89a998829465a0f5d194cba5fb1b3a961) |
| **CAP-0084 Muxed Withdraw (1 XLM)** | [`553d0460...7e0091`](https://stellar.expert/explorer/testnet/tx/553d04604ea58033a5233ecf60a173654fc2d682017a44dca06bab50897e0091) |
| **Verified x402 Payments** | [`dce50175...ac7530`](https://stellar.expert/explorer/testnet/tx/dce5017579b88152b56dd7be1ab4fe68e5ff9d9a5f7c98f237df1255c8ac7530) · [`e9caf495...37dc504`](https://stellar.expert/explorer/testnet/tx/e9caf49585f6e2080350948be60a9cfdcc2923a826ff78f281db69fc437dc504) · [`88cb1157...e1ef52`](https://stellar.expert/explorer/testnet/tx/88cb1157d51c5c00de99d4ebc9c8bce0a92ad7671d9d4fef4c5e3adf42e1ef52) · [`10a008d9...4650f`](https://stellar.expert/explorer/testnet/tx/10a008d98fded91bd279277de8d927ae7056b47d310723a4538bae2473a4650f) |

Full public deployment metadata is tracked in [deployment.testnet.json](./deployment.testnet.json).

---

## How to Run

### Prerequisites
- **Node.js `>= 22.12.0`** (`npm` workspaces)
- Optional (only to recompile/test the Rust contract): **Rust (`wasm32v1-none`)** and **`stellar-cli` v30.0.1**

### Try Live Without Installing Anything

Open [`https://agentguard-stellar.netlify.app`](https://agentguard-stellar.netlify.app) and click **Run agent mission** (4-step Prompt-Injection Trap) or inspect the live x402 challenge header directly:

```bash
curl -i https://agentguard-stellar.netlify.app/x402/market-brief
```

### One-Command Local Launch

```bash
git clone https://github.com/0xNexel/agentguard-stellar.git
cd agentguard-stellar
npm install
npm run demo
```

What `npm run demo` does automatically:
1. Builds `@agentguard/sdk`, `@agentguard/server`, `@agentguard/cli`, and `@agentguard/web`.
2. If `.env` is absent, automatically creates 5 fresh Testnet accounts via Friendbot, deploys a fresh `AgentGuardVault` instance from the verified Protocol 30 `wasmHash`, initializes it, deposits 25 XLM, sets policies for both `x402_bot` (`primary`) and `ops_bot` (`ops`), and saves `.env` locally.
3. Launches:
   - **x402 v2 Server & Mission Control API:** `http://127.0.0.1:4020`
   - **Mission Control Dashboard UI:** `http://localhost:5173`

### CLI Usage

```bash
# Inspect live vault balance, multi-agent limits, and rolling budgets on Testnet
npm run cli -- status

# Run the 4-step Prompt-Injection Trap Mission against Testnet
npm run cli -- mission ops

# Pay an HTTP 402 resource using the on-chain Policy Vault
npm run cli -- pay http://127.0.0.1:4020/x402/market-brief

# Trigger simulated prompt-injection attacks (blocked on-chain by Soroban)
npm run cli -- attack over-limit
npm run cli -- attack rogue-merchant

# Stream decoded #[contractevent] audit records via Soroban RPC getEvents
npm run cli -- audit
```

### Tests

```bash
# TypeScript SDK tests (10 tests via node:test)
npm run test

# Soroban Rust unit & invariant stress tests (22 tests)
npm run test:contract
```

---

## Soroban Policy Error Reference

| Code | Name | Meaning |
|---:|---|---|
| `#3` | `VaultPaused` | Global emergency kill-switch is active |
| `#5` | `AgentInactive` | Individual agent key is frozen by owner |
| `#6` | `SessionExpired` | Agent session timestamp (`expires_at`) elapsed |
| `#8` | `ExceedsPerTxLimit` | Amount exceeds `per_tx_limit` |
| `#9` | `ExceedsWindowLimit` | Amount exceeds remaining rolling window cap |
| `#10` | `MerchantNotAllowed` | Recipient missing from strict `allowed_merchants` list |
| `#11` | `AssetNotAllowed` | Asset SAC not in `allowed_assets` |
| `#14` | `DuplicateMemoNonce` | 32-byte `payment_id` already consumed (replay block) |

---

## What's Built vs. Next

- **Built & Verified on Testnet:**
  - `AgentGuardVault` Soroban Rust contract (`soroban-sdk 30.0.0`, 22/22 unit & invariant tests passing, deployed on Stellar Testnet).
  - `@agentguard/sdk` wrapping Stellar JS SDK v17.4.0, x402 v2 headers, error parsing, `getEvents` decoding, CAP-0084 `MuxedAddress` builder/withdrawal, and zero-Rust Testnet bootstrapper (10/10 unit tests).
  - `@agentguard/server`, `@agentguard/cli`, and `@agentguard/web` Mission Control with multi-agent deck, 4-step Prompt-Injection Trap Mission, CAP-0084 withdrawals, optional Varial/Freighter connect, and GitHub Actions CI.
- **What's Next (Out of Scope for Hackathon):**
  - Full Freighter/Varial browser-wallet transaction signing for owner actions on Mainnet (currently owner actions sign via local `.env` so judges can test the full workflow in one command without needing funded browser wallets).
  - MPP streaming micropayment channels for token-metered LLM inference.

## License
MIT © 2026 Roman Sharstsiuk (`0xNexel`)
