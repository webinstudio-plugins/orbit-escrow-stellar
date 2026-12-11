# OrbitEscrow — Autonomous AI-Agent & Freelancer Hash-Locked Milestone Escrow on Stellar

[![Live Demo](https://img.shields.io/badge/Live%20App-GitHub%20Pages-00c2ff?style=for-the-badge)](https://webinstudio-plugins.github.io/orbit-escrow-stellar/)
[![Network](https://img.shields.io/badge/Stellar-Testnet%20Verified-2ee59d?style=for-the-badge)](https://stellar.expert/explorer/testnet/tx/5a1370ba506b23597b1687946a6872f586d8ad83978af5de0af0b2a36ce35920)
[![License: MIT](https://img.shields.io/badge/License-MIT-7c5cff?style=for-the-badge)](./LICENSE)

> Built for **Stellar Hacks: Full Orbit** — Trustless milestone payouts for autonomous AI agents and global solo contractors using native **Stellar L1 (`ClaimableBalance` + `ManageData` + `Memo.hash`)** and **Soroban Testnet RPC**.

**Live Interactive App:** https://webinstudio-plugins.github.io/orbit-escrow-stellar/

---

## Why OrbitEscrow?

Autonomous AI agents and freelancers need **zero-custodian**, **cryptographically verifiable** milestone payouts without paying middleman escrow fees or relying on centralized servers:

1. **Zero-Cost Testnet Provisioning (`friendbot.stellar.org`)**: Generates ephemeral Client & Agent keypairs in-memory and funds both on Stellar Testnet in one click.
2. **On-Chain Deliverable Commitment (`ManageData` + `Memo.hash`)**: Anchors the exact SHA-256 digest of the milestone acceptance spec directly onto Stellar L1.
3. **Time-Bound Atomic Escrow (`Operation.createClaimableBalance`)**:
   - **Agent Predicate:** `Claimant.predicateBeforeAbsoluteTime(deadline)` — Agent can claim locked XLM once the deliverable passes SHA-256 verification.
   - **Client Auto-Clawback Predicate:** `Claimant.predicateNot(Claimant.predicateBeforeAbsoluteTime(deadline))` — Client automatically reclaims funds if the deadline expires.
4. **Atomic Settlement & Audit Receipt (`Operation.claimClaimableBalance` + `ManageData`)**: Records the settlement proof and links back to the lock transaction on-chain.
5. **Live Soroban Testnet Telemetry (`soroban-testnet.stellar.org`)**: Queries `getHealth`, `getLatestLedger`, `getNetwork`, and tracks the Native XLM Stellar Asset Contract (`CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`).

---

## Real Verified Stellar Testnet Execution Proofs

All hashes below were executed live against `https://horizon-testnet.stellar.org` and `https://soroban-testnet.stellar.org` (full JSON stored in [`testnet-proofs.json`](./testnet-proofs.json)).

| Proof Item | Verified On-Chain Value | Explorer / Details |
| --- | --- | --- |
| **Milestone ID** | `MS-01-ORBIT-AUDIT` | `50.0000000 XLM` |
| **Deliverable SHA-256** | `c6eb7d5b2ed22dd9aa952999c187652923dd8fd2d66f770ca62b9aaea201899a` | Verified on-chain via `Memo.hash` + `ManageData` |
| **Claimable Balance ID** | `000000001a2a2c5ce5621c51b5b2a70646e5f8d2b48fdca3be98e4b414c877f19e3387ae` | Dual time-bound predicates |
| **TX #1 (Lock + ManageData)** | `5a1370ba506b23597b1687946a6872f586d8ad83978af5de0af0b2a36ce35920` | [View on stellar.expert ↗](https://stellar.expert/explorer/testnet/tx/5a1370ba506b23597b1687946a6872f586d8ad83978af5de0af0b2a36ce35920) (Ledger `#6200854`) |
| **TX #2 (Claim + Receipt)** | `68e191f1b56f42ecee398ac43ffe5a5c37ff5870dee2abdd14e52024e750910e` | [View on stellar.expert ↗](https://stellar.expert/explorer/testnet/tx/68e191f1b56f42ecee398ac43ffe5a5c37ff5870dee2abdd14e52024e750910e) (Ledger `#6200855`) |
| **Client Account** | `GDQUK67KIRG2KKDIPNU7UPTSAE6IY34XOBO6MMT7TEQL73MSJ3B7O42X` | [stellar.expert ↗](https://stellar.expert/explorer/testnet/account/GDQUK67KIRG2KKDIPNU7UPTSAE6IY34XOBO6MMT7TEQL73MSJ3B7O42X) (Final: `9949.9999700 XLM`) |
| **Agent Account** | `GDJ5PKYX3QJHYSUDIOCGJNVNEUNAMW6HTUDMO37I5VFFEDQRAA62EKCD` | [stellar.expert ↗](https://stellar.expert/explorer/testnet/account/GDJ5PKYX3QJHYSUDIOCGJNVNEUNAMW6HTUDMO37I5VFFEDQRAA62EKCD) (Final: `10049.9999700 XLM`) |
| **Soroban Ledger / SAC** | Ledger `#6200855` (Protocol `v30`) | `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |

> **Security Note:** Ephemeral keypairs are generated strictly in-memory for each run. Zero secret keys (`S...`) are ever written to disk or committed to Git.

---

## Project Structure

- [`src/escrow-core.mjs`](./src/escrow-core.mjs) — Shared isomorphic Stellar L1 + Soroban RPC escrow engine (Node & Browser).
- [`scripts/run-testnet-proof.mjs`](./scripts/run-testnet-proof.mjs) — End-to-end live Stellar Testnet proof runner.
- [`docs/`](./docs/) — 24/7 GitHub Pages interactive web app (live Horizon/Soroban verification + browser-side live Testnet escrow runner + SHA-256 tamper detector + JSON audit receipt export).
- [`tests/escrow.test.mjs`](./tests/escrow.test.mjs) — 12 automated tests (predicate builders, SHA-256 verification, Soroban RPC parser, live Horizon tx verification, and secret-leak scanner).
- [`testnet-proofs.json`](./testnet-proofs.json) — Machine-readable verified Stellar Testnet audit receipt.

---

## Run Locally & Verify

```bash
npm install
npm run build   # Bundle browser app (docs/app.bundle.js)
npm run proof   # Execute live Testnet Friendbot -> Lock -> Verify -> Claim
npm test        # Run all 12 unit + live Horizon/Soroban integration tests
```
