# AGENTS.md — Automated Judge & Developer Verification Guide

This file provides deterministic commands for verifying **AgentGuard** (`Stellar Hacks: Full Orbit`).

## 1. Quick Start (Node >= 22.12.0)

```bash
npm install
npm run test
npm run build
npm run demo
```

- `npm run demo` auto-provisions Testnet accounts + deploys a fresh `AgentGuardVault` instance from `deployment.testnet.json` (`wasmHash: 18870d2089452817da9018da2b5e3d61d03f87437ef0a48de7bde628a171ac6c`) if `.env` does not exist yet, then starts:
  - Backend x402 v2 & Control API: `http://127.0.0.1:4020`
  - Frontend Mission Control UI: `http://localhost:5173`

## 2. Smart Contract Verification (Requires Rust + stellar-cli 30.0.1)

```bash
cargo test --manifest-path contracts/agentguard-vault/Cargo.toml
stellar contract build --manifest-path contracts/agentguard-vault/Cargo.toml --optimize
```

## 3. End-to-End CLI Checks (While `npm run demo` or `npm run dev` is running)

```bash
npm run cli -- status
npm run cli -- mission ops
npm run cli -- pay http://127.0.0.1:4020/x402/market-brief
npm run cli -- attack over-limit
npm run cli -- attack rogue-merchant
npm run cli -- audit
```

Expected behavior:
- `pay http://127.0.0.1:4020/x402/market-brief` settles `0.5 XLM` on Stellar Testnet and returns HTTP 200 JSON.
- `attack over-limit` exits with code `2` and prints `Error(Contract, #8) ExceedsPerTxLimit`.
- `attack rogue-merchant` exits with code `2` and prints `Error(Contract, #10) MerchantNotAllowed`.
