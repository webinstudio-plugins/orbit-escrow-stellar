import {
  NATIVE_XLM_SAC, formatXlmAmount, sha256Hex, stroopsToXlm, xlmToStroops,
} from './escrow-core.mjs';
import {
  afterDeadline, check, createEscrow, makeFundedSigner, network, previewHash, readBalance, readEscrow,
  reclaimEscrow, releaseEscrow, requireTestnet, retryRead, tamperTest, verifyDeployment,
} from './soroban.mjs';

export function validatePublicText(text) {
  check(typeof text === 'string' && text.trim().length > 0, 'Provide a public test deliverable.');
  check(!/S[A-Z2-7]{55}/.test(text), 'Remove private keys. Use only public test data.');
  check(new TextEncoder().encode(text).length <= 4096, 'Use at most 4,096 UTF-8 bytes.');
}

export function validateInputs({ title, amount, seconds, payload }) {
  validatePublicText(title);
  validatePublicText(payload);
  check(new TextEncoder().encode(title).length <= 120, 'Use up to 120 bytes for the milestone title.');
  check([12, 300, 3600, 86400, 604800].includes(seconds), 'Choose a supported deadline.');
  const amountXlm = formatXlmAmount(amount);
  check(xlmToStroops(amountXlm) <= 5000n * 10000000n, 'Choose up to 5,000 Testnet XLM.');
  return { title: title.trim(), amountXlm, seconds, payload };
}

// Keep signers in a closure. Only the allow-listed public receipt is exported.
// Once the lock is confirmed, retrying cannot accidentally start a second lock.
export function createRun(deployment, inputs, wallet, progress) {
  const { contractId, wasmHash, accounts } = deployment;
  const { title, amountXlm, seconds, payload } = validateInputs(inputs);
  const refundDemo = seconds === 12;
  check(!refundDemo || !wallet, 'The 12-second refund demo uses sandbox wallets only.');
  let agent;
  let client = wallet;
  const tracker = {};
  const receipt = {
    protocol: 'OrbitEscrow', version: '2.0.0', network: 'Stellar Testnet',
    contractId, wasmHash, nativeXlmSac: NATIVE_XLM_SAC, mode: wallet ? 'Freighter' : 'Sandbox',
    outcome: refundDemo ? 'refund' : 'release',
    milestone: { title, amountXlm, deliverable: payload }, transactions: {},
  };

  async function reclaim() {
    const { transactions: tx, escrowId: id, milestone } = receipt;
    check(tx.create && !tx.release && !wallet, 'Sandbox refund unavailable.');
    if (!tx.reclaim) {
      if (tracker.pending) {
        progress('reclaim', 'Checking the original refund transaction…');
      } else {
        progress('wait', 'Waiting for the first ledger after expiry…');
        receipt.eligible = await afterDeadline(milestone.deadline, (ledger, remaining) =>
          progress('wait', `Ledger ${ledger.toLocaleString('en-US')} · ${remaining}s to deadline. Waiting for a later ledger…`));
        progress('reclaim', 'Client signing the refund now that the deadline has passed…');
        receipt.before = await readBalance(client.address, agent.address);
      }
      tx.reclaim = await reclaimEscrow(contractId, client, id, agent, tracker);
    }
    progress('confirm', 'Checking the refund and client balance…');
    [receipt.escrow, receipt.after] = await Promise.all([
      readEscrow(contractId, client.address, id), readBalance(client.address, agent.address),
    ]);
    const delta = BigInt(receipt.after.stroops) - BigInt(receipt.before.stroops);
    check(receipt.escrow.value.status === 'Reclaimed' && delta === xlmToStroops(amountXlm),
      'The read-back did not match the refund. Inspect the confirmed transaction.');
    receipt.clientNetXlm = stroopsToXlm(delta);
    receipt.generatedAt = new Date().toISOString();
    progress('done', `Escrow #${id} reclaimed. Client balance +${receipt.clientNetXlm} XLM.`);
    return receipt;
  }

  async function run() {
    const tx = receipt.transactions;
    if (!tx.create && !tracker.pending) {
      progress('fund', 'Checking the live contract and native XLM asset…');
      await requireTestnet();
      await verifyDeployment(contractId, accounts.deployer, wasmHash);
      progress('fund', wallet ? 'Funding the temporary agent…' : 'Funding both wallets with Friendbot…');
      [client, agent] = await Promise.all([client || makeFundedSigner(), agent || makeFundedSigner()]);
      receipt.accounts = { client: client.address, agent: agent.address };
      const sha256 = await sha256Hex(payload);
      const preview = await previewHash(contractId, client.address, payload);
      check(preview.value === sha256, 'Local SHA-256 disagrees with the deployed WASM.');
      progress('create', wallet ? 'Preparing your Freighter Testnet transaction…' : 'Locking XLM in the Soroban contract…');
      const latest = await retryRead(() => network.getLatestLedger());
      const deadline = Number(latest.closeTime) + seconds;
      receipt.baseLedger = { sequence: latest.sequence, closeTime: latest.closeTime };
      Object.assign(receipt.milestone, { sha256, preview, deadline });
    } else if (!tx.create) {
      progress('create', 'Checking the original lock transaction…');
    }
    if (!tx.create) {
      tx.create = await createEscrow(contractId, client, agent, receipt.milestone, undefined, tracker);
      receipt.escrowId = tx.create.returnValue;
    }

    const id = receipt.escrowId;
    if (receipt.outcome === 'refund') return reclaim();
    if (!receipt.tamper) {
      progress('tamper', 'Simulating a release with one extra byte…');
      receipt.tamper = await tamperTest(contractId, agent.address, id, payload);
    }

    if (!tx.release) {
      if (tracker.pending) {
        progress('release', 'Checking the original release transaction…');
      } else {
        progress('release', 'Submitting the exact committed bytes for settlement…');
        const current = await readEscrow(contractId, agent.address, id);
        check(current.value.status === 'Open', 'Escrow is already settled. Check the inspector before a new run.');
        receipt.before = await readBalance(agent.address, client.address);
      }
      // Sandbox client covers the release fee. A wallet run never prompts for
      // a second signature, so its temporary agent pays its own network fee.
      tx.release = await releaseEscrow(contractId, agent, id, payload, wallet ? undefined : client, tracker);
    }

    progress('confirm', 'Checking settlement and the agent balance…');
    [receipt.escrow, receipt.after] = await Promise.all([
      readEscrow(contractId, agent.address, id), readBalance(agent.address, client.address),
    ]);
    const delta = BigInt(receipt.after.stroops) - BigInt(receipt.before.stroops);
    const fee = wallet ? BigInt(tx.release.feeChargedStroops) : 0n;
    check(receipt.escrow.value.status === 'Released' && delta + fee === xlmToStroops(amountXlm),
      'The read-back did not yet match the release. Inspect the confirmed transaction.');
    receipt.agentNetXlm = stroopsToXlm(delta);
    receipt.generatedAt = new Date().toISOString();
    progress('done', `Escrow #${id} released. Agent balance ${delta < 0n ? '' : '+'}${receipt.agentNetXlm} XLM.`);
    return receipt;
  }
  // Recovery for an interrupted sandbox release. This is only exposed for
  // a confirmed, still-open lock and requires a fresh, explicit button press.
  async function recoverExpired() {
    check(!wallet && receipt.escrowId && !receipt.generatedAt && !tracker.pending, 'No pending sandbox escrow.');
    const now = await retryRead(() => network.getLatestLedger());
    check(Number(now.closeTime) > receipt.milestone.deadline, 'The refund deadline has not passed.');
    receipt.outcome = 'refund';
    return reclaim();
  }
  return { run, receipt, recoverExpired, get pendingHash() { return tracker.pending?.hash; } };
}
