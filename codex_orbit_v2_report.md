# OrbitEscrow v2.0 · Testnet verification

12 December 2026 UTC · [Live app](https://webinstudio-plugins.github.io/orbit-escrow-stellar/) · [Application revision `dcb7c70`](https://github.com/webinstudio-plugins/orbit-escrow-stellar/commit/dcb7c70143b368071c9dd1faca886d2e0ae7112e) · [Soroban CI](https://github.com/webinstudio-plugins/orbit-escrow-stellar/actions/runs/48968082928) · [Pages deployment](https://github.com/webinstudio-plugins/orbit-escrow-stellar/actions/runs/48968081648) · [JSON receipt](https://webinstudio-plugins.github.io/orbit-escrow-stellar/testnet-proofs.json)

**The deployed contract verified the exact deliverable bytes and paid the agent 50 XLM in one invocation.** A one-byte change failed the WASM simulation. A second escrow returned 15 XLM to its client after expiry.

| Deployment | Verified value |
| --- | --- |
| Stellar Testnet · protocol 30 | [`CARTLLI445X5IX7HWQPJRSVWL6Z4SYV4H2AAE4IPA6UFDEJTDJXL3XSL`](https://stellar.expert/explorer/testnet/contract/CARTLLI445X5IX7HWQPJRSVWL6Z4SYV4H2AAE4IPA6UFDEJTDJXL3XSL) |
| Native XLM asset contract | [`CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`](https://stellar.expert/explorer/testnet/contract/CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC) |
| Release WASM | [24,095 bytes](https://webinstudio-plugins.github.io/orbit-escrow-stellar/orbit_escrow.wasm) · Rust 1.95.0 · Soroban SDK 22.0.11 · `wasm32v1-none` |
| WASM SHA-256 | `ff3545ba5396ae8a130f0682d8cc34defda914ac44ead58616eacc50aad96092` |
| Deployment | [Upload](https://stellar.expert/explorer/testnet/tx/3f681ffcec95686ec2a71b7484295d16ce2b4ded19da7e572393a749f81a66fa) at 6,209,540 · [Instantiate](https://stellar.expert/explorer/testnet/tx/6948575aaac4c4dd8f2eb57528a2d446021e3892ba9a00e8e5e0b27ece9621e7) at 6,209,541 |

The [Actions artifact](https://github.com/webinstudio-plugins/orbit-escrow-stellar/actions/runs/48968082928/artifacts/16614137625), local build download, public WASM and RPC contract code all matched. Horizon and Stellar Expert confirmed **6 of 6** original transactions. The verifier also checked the signatures, events and historical ledger changes.

## Original proof

| Scenario | Ledger | Observed result |
| --- | --- | --- |
| A · [Lock #1](https://webinstudio-plugins.github.io/orbit-escrow-stellar/?escrow=1#inspector) | [6,209,542](https://stellar.expert/explorer/testnet/tx/0d10e7a26224db79e0dc5014b898126a646cc9985272af8653b1e43368c54cbd) | The native XLM contract credited 500,000,000 stroops to the vault. |
| B · Add one space | 6,209,542 | `HashMismatch` (#8). The record stayed `Open` with 50 XLM locked. Simulation only, no submitted transaction. |
| C · Release #1 | [6,209,543](https://stellar.expert/explorer/testnet/tx/270c656be45028e3a1ec7314bca742ea5394183a4cc89fe44bf9ce44cb7684cb) | `orbit/released` and the native transfer appeared in the same transaction. The agent gained **50.0000000 XLM**. |
| D · [Refund #2](https://webinstudio-plugins.github.io/orbit-escrow-stellar/?escrow=2#inspector) | [6,209,544](https://stellar.expert/explorer/testnet/tx/adbeb86cf11fb5d91ad47665c6af75b8ff8f719b30f8a889b63017009aad7a22) → [6,209,547](https://stellar.expert/explorer/testnet/tx/f7ec3c0cdf9c2b4b428917cf99af467ae35532bc9e1a200a47c257b823a2fd4d) | The 12-second deadline ended at 10:29:39 UTC. The client signed the reclaim and gained **15.0000000 XLM** at 10:29:47 UTC. |

The deployer sponsored all four escrow operations. Total network charges for the six transactions were **63.6887681 Testnet XLM**, including upload and initial storage rent. Outstanding principal fell to **0 XLM**. The [root receipt](./testnet-proofs.json) and its Pages copy were byte-identical.

## Published app and repeatability

- **Desktop release [#9](https://webinstudio-plugins.github.io/orbit-escrow-stellar/?escrow=9#inspector)** · [6,210,177](https://stellar.expert/explorer/testnet/tx/f145c19159de31afbd3a087ebc2e15fcea330f1fee380c6656dc662b519563de) → [6,210,178](https://stellar.expert/explorer/testnet/tx/437673dcc94808e7d64232adc04cb844a0032a6db3a867c2c2aa0f3f5a6c96a7). The published app rejected tampering and paid exactly 50 XLM.
- **Mobile refund [#10](https://webinstudio-plugins.github.io/orbit-escrow-stellar/?escrow=10#inspector)** · [6,210,181](https://stellar.expert/explorer/testnet/tx/b3232b3420e4454f29f18f46d371708c5dab548e6831bc753e49cdb012685b70) → [6,210,184](https://stellar.expert/explorer/testnet/tx/284eaec4765dae33ba477771e5ee079c11919803faf452987885a1d2a313016c). The sandbox waited for a later ledger and returned exactly 15 XLM.
- **Ledger 6,210,193** · All 10 records reconciled with `get_stats` and the native balance. Seven releases totaled 203 XLM, three refunds totaled 45 XLM, and the vault held 0 XLM. Later runs change these totals.
- **Automated checks** · 20/20 Rust and 47/47 Node tests passed, including 13 live checks. Nine production assets returned HTTP 200 and matched their local bytes. Chrome passed nine viewports from 320 to 1,440 px with zero console errors. Automated accessibility scans at 390 and 1,440 px reported zero violations.
- **Signing and recovery** · On [#8](https://webinstudio-plugins.github.io/orbit-escrow-stellar/?escrow=8#inspector) an in-memory Freighter API adapter signed a real 1 XLM Testnet lock. After eight interrupted confirmation reads the app recovered both hashes with one client signature and two submissions. The installed extension popup remains untested.
- **Repository checks** · No Stellar secret patterns found in tracked files, unignored files or reachable commits. No tracked MP3, MP4 or frame captures. `npm audit` reported zero known vulnerabilities.

### Reproduce the checks

Use Node.js 22+ and Chrome. These commands only read Testnet.

```sh
npm ci
npm run build
npm run verify
npm test
npm run test:pages
```

To submit a new release and refund using temporary Friendbot wallets, run `npm run test:pages -- --sandbox --refund`. Keep the tab open while using the app. Only the agent can release and only the client can reclaim after expiry. Released payloads are public. SHA-256 verifies byte equality and cannot assess quality. Testnet may reset. This demonstration has no independent security audit.
