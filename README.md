# OrbitEscrow v2.0

[![Soroban CI](https://github.com/webinstudio-plugins/orbit-escrow-stellar/actions/workflows/soroban-ci.yml/badge.svg?branch=main)](https://github.com/webinstudio-plugins/orbit-escrow-stellar/actions/workflows/soroban-ci.yml)
[![License MIT](https://img.shields.io/badge/license-MIT-4979ac)](./LICENSE)

**A signed XLM milestone escrow on Stellar Testnet.** A client locks native XLM against a SHA-256 commitment. A Soroban contract verifies the exact delivered bytes and pays the designated agent in the same invocation. If the deadline passes first, the client can sign a refund.

[Open the live app](https://webinstudio-plugins.github.io/orbit-escrow-stellar/) · [Inspect the contract](https://stellar.expert/explorer/testnet/contract/CARTLLI445X5IX7HWQPJRSVWL6Z4SYV4H2AAE4IPA6UFDEJTDJXL3XSL) · [Download the WASM](./docs/orbit_escrow.wasm) · [Read the receipt](./testnet-proofs.json) · [Verification report](./codex_orbit_v2_report.md)

| Deployment | Verified value |
| --- | --- |
| OrbitEscrow contract | [`CARTLLI445X5IX7HWQPJRSVWL6Z4SYV4H2AAE4IPA6UFDEJTDJXL3XSL`](https://stellar.expert/explorer/testnet/contract/CARTLLI445X5IX7HWQPJRSVWL6Z4SYV4H2AAE4IPA6UFDEJTDJXL3XSL) |
| Native XLM SAC | [`CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`](https://stellar.expert/explorer/testnet/contract/CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC) |
| SHA-256 of the 24,095-byte WASM | `ff3545ba5396ae8a130f0682d8cc34defda914ac44ead58616eacc50aad96092` |
| Build and execution | [Rust 1.95.0 · Soroban SDK 22.0.11 · wasm32v1-none](https://github.com/webinstudio-plugins/orbit-escrow-stellar/actions/runs/48963244029) · Testnet protocol 30 |

[![OrbitEscrow Testnet workspace showing RPC telemetry, the escrow runner and a settled record](./proofs/workspace.png)](https://webinstudio-plugins.github.io/orbit-escrow-stellar/)

*Browser capture from 12 December 2026. Open the app for current contract totals.*

## Try it in under a minute

1. Open the [workspace](https://webinstudio-plugins.github.io/orbit-escrow-stellar/#workspace) and click **Run sandbox escrow**. Friendbot funds two temporary Testnet wallets. Keep the tab open until the release confirms.
2. Watch the client lock XLM. The runner adds one space and simulates `verify_and_release`. The deployed WASM returns `HashMismatch` and the runner reads back the unchanged open record. The agent then signs the authentic payload and receives XLM.
3. Open **Inspect** for the new ID or see the [original release #1](https://webinstudio-plugins.github.io/orbit-escrow-stellar/?escrow=1#inspector) and [refund #2](https://webinstudio-plugins.github.io/orbit-escrow-stellar/?escrow=2#inspector). **Permalink** opens a shareable live record with just the ID in the URL. Download the run receipt or inspect the [six original transactions](https://webinstudio-plugins.github.io/orbit-escrow-stellar/#proofs).

**Try a refund.** In Sandbox, set the amount to **15** and choose **12s refund** under Deadline. Click **Run 12-second refund** and keep the tab open. The runner waits until a ledger closes strictly after the deadline, then the client signs `reclaim_expired`. The temporary agent covers the refund fee so the client receives exactly 15 XLM. The receipt includes the starting ledger, deadline, first observed eligible ledger and confirmed refund.

**If a connection drops**, keep the tab open and choose **Check submitted transaction**. The runner looks up the original signed hash before it lets you start another escrow. You can resume a confirmed lock in the same tab. An expired, open sandbox lock can also be reclaimed from its inspector while the temporary signer is available.

**No wallet or faucet needed for read-only checks.** Use **Check in WASM** to compare two SHA-256 digests. In the inspector, open **Verify a deliverable** for escrow #1, try **Check hash**, then **Add one space**. The preview simulates the deployed contract without signing or submitting anything.

**Freighter** connects a funded Stellar Testnet account as the client. Review and sign the lock in Freighter. The demo pays a temporary agent and the agent covers its own release fee. The app checks the network, account, transaction hash and signature. Switch to **Sandbox** to disconnect locally. If an open wallet-funded escrow expires, reconnect the same client, inspect its ID and sign **Reclaim expired XLM**.

## What the contract enforces

```mermaid
flowchart LR
  C["Client signature"] --> L["create_escrow<br/>SHA-256 commitment + deadline"]
  L --> V["Open escrow<br/>XLM held by contract via SEP-41"]
  V --> H{"Agent signs<br/>ledger time ≤ deadline"}
  H --> D{"SHA-256 of supplied bytes<br/>equals commitment?"}
  D -->|Yes| A["Released<br/>SAC pays stored agent"]
  D -->|No| E["HashMismatch<br/>funds stay locked"]
  V --> T{"Client signs<br/>ledger time > deadline"}
  T --> R["Reclaimed<br/>SAC refunds stored client"]
```

The [Rust contract](./contracts/orbit-escrow/src/lib.rs) calls the Soroban host's SHA-256 function from the deployed WASM before transferring funds.

```rust
let computed: BytesN<32> = env.crypto().sha256(&deliverable_payload).into();
if computed != escrow.deliverable_hash {
    return Err(OrbitError::HashMismatch);
}
```

- **Authorization.** The client signs creation and reclaim. The agent signs release. Neither settlement method accepts a new recipient. The exact deadline belongs to the agent. A refund needs a separate invocation after expiry.
- **Asset and accounting.** The constructor binds the native XLM Stellar Asset Contract. Other token addresses are rejected. One XLM equals 10,000,000 stroops. Checked integer accounting tracks outstanding principal and cumulative releases and refunds. A failed transfer rolls back the whole invocation.
- **Storage and evidence.** IDs start at 1. Each persistent record holds the participants, token, amount, commitment, title, deadline, status and timestamps. Writes extend record, instance and code TTLs toward 1,555,200 ledgers, capped by the network. Long-lived entries may require restoration. The contract emits `orbit / created`, `orbit / released` and `orbit / reclaimed` events.
- **Read-only API.** `get_token()`, `get_stats()`, `get_escrow(id)` and `verify_hash_preview(payload)` use RPC simulation. The app also compares the deployed WASM checksum with the published artifact before signing.

In [Classic v1](./proofs/classic-v1.json), `ManageData` and a memo recorded the commitment. `ClaimableBalance` enforced time and claimant predicates, leaving hash verification to the app. In v2 the contract enforces the digest, signer, deadline and single-use payout.

## Original Testnet execution

At deployment on **12 December 2026 UTC**, two escrows locked **65 XLM** in total. The receipt snapshot at ledger **6,209,547** shows **50 XLM released**, **15 XLM reclaimed** and **0 XLM outstanding**. The public app creates new escrows on this same contract, so live totals can grow.

| Action | Horizon ledger | Stellar Expert transaction |
| --- | ---: | --- |
| Upload WASM | [`6,209,540`](https://horizon-testnet.stellar.org/transactions/3f681ffcec95686ec2a71b7484295d16ce2b4ded19da7e572393a749f81a66fa) | [`3f681ffcec95686ec2a71b7484295d16ce2b4ded19da7e572393a749f81a66fa`](https://stellar.expert/explorer/testnet/tx/3f681ffcec95686ec2a71b7484295d16ce2b4ded19da7e572393a749f81a66fa) |
| Deploy with native SAC | [`6,209,541`](https://horizon-testnet.stellar.org/transactions/6948575aaac4c4dd8f2eb57528a2d446021e3892ba9a00e8e5e0b27ece9621e7) | [`6948575aaac4c4dd8f2eb57528a2d446021e3892ba9a00e8e5e0b27ece9621e7`](https://stellar.expert/explorer/testnet/tx/6948575aaac4c4dd8f2eb57528a2d446021e3892ba9a00e8e5e0b27ece9621e7) |
| Lock 50 XLM · #1 | [`6,209,542`](https://horizon-testnet.stellar.org/transactions/0d10e7a26224db79e0dc5014b898126a646cc9985272af8653b1e43368c54cbd) | [`0d10e7a26224db79e0dc5014b898126a646cc9985272af8653b1e43368c54cbd`](https://stellar.expert/explorer/testnet/tx/0d10e7a26224db79e0dc5014b898126a646cc9985272af8653b1e43368c54cbd) |
| Release 50 XLM · #1 | [`6,209,543`](https://horizon-testnet.stellar.org/transactions/270c656be45028e3a1ec7314bca742ea5394183a4cc89fe44bf9ce44cb7684cb) | [`270c656be45028e3a1ec7314bca742ea5394183a4cc89fe44bf9ce44cb7684cb`](https://stellar.expert/explorer/testnet/tx/270c656be45028e3a1ec7314bca742ea5394183a4cc89fe44bf9ce44cb7684cb) |
| Lock 15 XLM · #2 | [`6,209,544`](https://horizon-testnet.stellar.org/transactions/adbeb86cf11fb5d91ad47665c6af75b8ff8f719b30f8a889b63017009aad7a22) | [`adbeb86cf11fb5d91ad47665c6af75b8ff8f719b30f8a889b63017009aad7a22`](https://stellar.expert/explorer/testnet/tx/adbeb86cf11fb5d91ad47665c6af75b8ff8f719b30f8a889b63017009aad7a22) |
| Reclaim 15 XLM · #2 | [`6,209,547`](https://horizon-testnet.stellar.org/transactions/f7ec3c0cdf9c2b4b428917cf99af467ae35532bc9e1a200a47c257b823a2fd4d) | [`f7ec3c0cdf9c2b4b428917cf99af467ae35532bc9e1a200a47c257b823a2fd4d`](https://stellar.expert/explorer/testnet/tx/f7ec3c0cdf9c2b4b428917cf99af467ae35532bc9e1a200a47c257b823a2fd4d) |

The [JSON receipt](./testnet-proofs.json) includes the exact UTF-8 deliverable, source accounts, fee payer, deployment salt, return values, event XDR, ledger times and read-backs. All six hashes are confirmed transactions. The negative control was a **simulation** and has no transaction hash.

| Check | Observation |
| --- | --- |
| Original deliverable | `7f26ca98c416ac0637ad53011e4acc879d7ab2d828226eb54f3ef99ab2776636` |
| One trailing space | `cae02b8bd29b5cd1a355f18748e60451ebd59b8a6baf26433cbd43c3358d8eb1` |
| Rejection at ledger 6,209,542 | `OrbitError::HashMismatch` (#8). Escrow #1 remained `Open` with 500,000,000 stroops locked. |
| Agent balance | 10,000.0000000 → 10,050.0000000 XLM |
| Refund window | Ledger time 10:29:27 UTC + 12 seconds. Escrow #2 was reclaimed at 10:29:47 UTC. |
| Client balance at refund | 9,935.0000000 → 9,950.0000000 XLM |

The ephemeral deployer sponsored the four escrow invocations with fee-bump envelopes. The measured balance changes therefore equal the principal exactly. All six transactions together charged **63.6887681 Testnet XLM**, including the WASM upload and initial storage extension. Network fees and rent vary. See `feeChargedStroops` on each transaction.

## Verify from a fresh clone

Use Node.js 22 or later and npm. CI uses Node.js 24. The browser tests use a locally installed Chrome through Playwright Core.

```sh
npm ci
npm run build
npm run verify
npm test
npm run test:browser
npm start
```

Open [the local workspace](http://127.0.0.1:4173/). The default verification commands are read-only on Testnet.

- `npm run verify` checks deployed bytecode, re-derives the contract ID and verifies the signatures. It compares the envelopes and results from Horizon and Stellar Expert, decodes the events, and reconstructs the account, vault and escrow changes from historical ledger entries.
- `npm test` runs 47 checks including 13 live checks. Use `npm run test:offline` for the 34 local checks.
- `npm run test:pages` runs the browser suite against GitHub Pages.

To exercise **new Testnet transactions** with ephemeral keys, use these commands individually.

```sh
npm run test:browser -- --sandbox
npm run test:browser -- --refund
npm run test:browser -- --wallet-fixture
npm run proof -- --local
npm run verify -- --local
```

Use `npm run test:pages -- --sandbox --refund` to test both paths through the published app. The wallet fixture uses the Freighter API shape with an in-memory Testnet signer, deliberately interrupts confirmation reads and checks that a single client signature suffices. It does not open a personal wallet.

The isolated proof run deploys a fresh instance and stores its public receipt at `.orbit-local/replay.json`. For a deliberate redeployment, `npm run proof` replaces both canonical receipt files. Rebuild and update the deployment references before publishing a replacement.

## Rebuild the contract

[GitHub Actions](./.github/workflows/soroban-ci.yml) runs the [20 Rust tests](./contracts/orbit-escrow/src/test.rs), checks the release size, uploads `orbit_escrow.wasm` and compares it byte for byte with the published file. The application job rebuilds the bundle and runs the Node suite. For a Rust-equipped machine, use the committed lockfile.

```sh
cd contracts/orbit-escrow
rustup toolchain install 1.95.0 --profile minimal
rustup target add wasm32v1-none --toolchain 1.95.0
cargo +1.95.0 test --locked
cargo +1.95.0 build --release --target wasm32v1-none --locked
```

## Scope and safety

This is a Testnet demonstration for **Stellar Hacks Full Orbit**. A hash lock suits pre-agreed bytes, such as a signed-off report or a known artifact. It cannot determine the quality of new work. Anyone can read a submitted payload, and simulation sends bytes to an RPC provider. Use public test data only. Temporary keys exist in memory for the tab or process lifetime. Closing the tab can make a temporary signer unavailable. Testnet resets and indexer retention can invalidate historical reads. This contract has not received an independent security audit.

[MIT license](./LICENSE) · [Deployment runner](./scripts/deploy-soroban-testnet.mjs) · [Verifier](./scripts/verify-testnet.mjs) · [Browser app](./docs/app-src.js)
