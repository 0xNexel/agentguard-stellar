# AgentGuard — On-Chain Policy Vault for Autonomous x402 Payments

**AgentGuard** is an on-chain spending guardrail and audit workbench built for **Stellar Protocol 30 ("Bell")** and **x402 v2** machine payments. Instead of giving an AI agent raw access to an unrestricted wallet, the vault enforces hard per-transaction limits, rolling time-window caps, strict merchant and asset allowlists, replay-proof payment IDs, and owner-controlled kill-switches directly inside a Soroban smart contract.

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

### Protocol 30 ("Bell") Highlights
- **`soroban-sdk` v30.0.0 & `stellar-cli` v30.0.1** targeting `wasm32v1-none`.
- **Typed `#[contractevent]` with `#[topic]`:** Every initialization, deposit, policy change, freeze/pause toggle, owner withdrawal, and payment emits indexed Soroban events streamed live into the UI and CLI via `rpc.Server.getEvents`.
- **CAP-0084 `MuxedAddress` Withdrawal:** `withdraw()` accepts native Protocol 30 `MuxedAddress` (`G...`, `M...`, `W...`) destinations and logs the full multiplexed routing address in `OwnerWithdrew`.

---

## Live Stellar Testnet Deployment

| Artifact | Identifier / Link |
|---|---|
| **Network** | Stellar Testnet (`Test SDF Network ; September 2015`) |
| **Contract ID** | [`CCREPM2AGIH4OQJQS2P2NGKPFR6HHR2ML7ILKLHAXJOA6U5EUTFQ4DB3`](https://stellar.expert/explorer/testnet/contract/CCREPM2AGIH4OQJQS2P2NGKPFR6HHR2ML7ILKLHAXJOA6U5EUTFQ4DB3) |
| **WASM Hash** | `18870d2089452817da9018da2b5e3d61d03f87437ef0a48de7bde628a171ac6c` |
| **Native XLM SAC** | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| **Upload WASM Tx** | [`6aad1109...83b40c5`](https://stellar.expert/explorer/testnet/tx/6aad1109cceaea363d390fff4b18d894c2cff5a1d7d96c6af0b90f52283b40c5) |
| **Deploy Tx** | [`ebc21b75...0dff10`](https://stellar.expert/explorer/testnet/tx/ebc21b756bc770ebc58f587fe5a34b4c0712e1c3813103e5c4ecfad0ce0dff10) |
| **Initialize Tx** | [`7bc91fba...958870`](https://stellar.expert/explorer/testnet/tx/7bc91fbaf5a9a9d2c74112c14de65498b18bbc872bed9d0df862556824958870) |
| **Deposit 25 XLM Tx** | [`b4669eff...42f6a2`](https://stellar.expert/explorer/testnet/tx/b4669eff6991d5e2ce0abb9f45879733fe04f230d8d84ca287bd4135bd42f6a2) |
| **Set Policy Tx** | [`422fd44e...fe1309`](https://stellar.expert/explorer/testnet/tx/422fd44e875d9fc4801f2566bac725d50f9ccd7d89f0b781df21bfaa23fe1309) |
| **Verified x402 Payment (0.5 XLM)** | [`dce50175...ac7530`](https://stellar.expert/explorer/testnet/tx/dce5017579b88152b56dd7be1ab4fe68e5ff9d9a5f7c98f237df1255c8ac7530) |

Full public deployment metadata is tracked in [deployment.testnet.json](./deployment.testnet.json).

---

## How to Run

### Prerequisites
- **Node.js `>= 22.12.0`** (`npm` workspaces)
- Optional (only to recompile/test the Rust contract): **Rust (`wasm32v1-none`)** and **`stellar-cli` v30.0.1**

### One-Command Launch

```bash
npm install
npm run demo
```

What `npm run demo` does automatically:
1. Builds `@agentguard/sdk`, `@agentguard/server`, `@agentguard/cli`, and `@agentguard/web`.
2. If `.env` is absent, automatically creates 4 fresh Testnet accounts via Friendbot, deploys a fresh `AgentGuardVault` instance from the verified Protocol 30 `wasmHash`, initializes it, deposits 25 XLM, sets strict agent limits (`2 XLM / tx`, `5 XLM / 24h`, strict merchant allowlist), and saves `.env` locally.
3. Launches:
   - **x402 v2 Server & Mission Control API:** `http://127.0.0.1:4020`
   - **Mission Control Dashboard UI:** `http://localhost:5173`

### CLI Usage

```bash
# Inspect live vault balance, limits, and rolling budget on Testnet
npm run cli -- status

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
# TypeScript SDK tests (node:test)
npm run test

# Soroban Rust unit tests (15 tests covering limits, rollovers, kill-switches, replay, muxed withdraw)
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
  - `AgentGuardVault` Soroban Rust contract (`soroban-sdk 30.0.0`, 15/15 unit tests passing, deployed on Stellar Testnet).
  - `@agentguard/sdk` wrapping Stellar JS SDK v17.4.0, x402 v2 base64 header encoding/decoding, contract error parsing, `getEvents` decoding, and pure-JS Testnet bootstrapper.
  - `@agentguard/server` serving HTTP `402 PAYMENT-REQUIRED` quotes and verifying on-chain `PaymentExecuted` events before returning HTTP `200 PAYMENT-RESPONSE`.
  - `@agentguard/cli` & `@agentguard/web` Mission Control dashboard with live red-team simulator, policy editor, kill-switches, and `getEvents` feed.
- **What's Next (Out of Scope for Hackathon):**
  - Freighter/Varial browser-wallet signing for owner policy updates (currently signed via local `.env` owner keypair for frictionless judge verification).
  - MPP streaming micropayment channels for token-metered LLM inference.

## License
MIT © 2026 Roman Sharstsiuk (`0xNexel`)
