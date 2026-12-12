import {
  NATIVE_XLM_SAC, formatXlmAmount, sha256Hex, stroopsToXlm, xlmToStroops,
} from './escrow-core.mjs';
import {
  check, createEscrow, makeFundedSigner, network, previewHash, readBalance, readEscrow,
  releaseEscrow, requireTestnet, retryRead, tamperTest, verifyDeployment,
} from './soroban.mjs';

export function validatePublicText(text) {
  check(typeof text === 'string' && text.trim().length > 0, 'Provide a public test deliverable.');
  check(!/S[A-Z2-7]{55}/.test(text), 'Remove private keys. Use only public test data.');
  check(new TextEncoder().encode(text).length <= 4096, 'Keep the demo payload under 4,097 UTF-8 bytes.');
}

export function validateInputs({ title, amount, seconds, payload }) {
  validatePublicText(title);
  validatePublicText(payload);
  check(new TextEncoder().encode(title).length <= 120, 'Use up to 120 bytes for the milestone title.');
  check([300, 3600, 86400, 604800].includes(seconds), 'Choose a supported deadline.');
  const amountXlm = formatXlmAmount(amount);
  check(xlmToStroops(amountXlm) <= 5000n * 10000000n, 'Choose up to 5,000 Testnet XLM.');
  return { title: title.trim(), amountXlm, seconds, payload };
}

// Keep signers in a closure. Only the allow-listed public receipt is exported.
// Once the lock is confirmed, retrying cannot accidentally start a second lock.
export function createRun(deployment, inputs, wallet, progress) {
  const { contractId, wasmHash, accounts } = deployment;
  const { title, amountXlm, seconds, payload } = validateInputs(inputs);
  let agent;
  let client = wallet;
  const receipt = {
    protocol: 'OrbitEscrow', version: '2.0.0', network: 'Stellar Testnet',
    contractId, wasmHash, nativeXlmSac: NATIVE_XLM_SAC, mode: wallet ? 'Freighter' : 'Sandbox',
    milestone: { title, amountXlm, deliverable: payload }, transactions: {},
  };

  async function run() {
    const tx = receipt.transactions;
    if (!tx.create) {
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
      Object.assign(receipt.milestone, { sha256, preview, deadline });
      tx.create = await createEscrow(contractId, client, agent, receipt.milestone);
      receipt.escrowId = tx.create.returnValue;
    }

    const id = receipt.escrowId;
    if (!receipt.tamper) {
      progress('tamper', 'Simulating a release with one extra byte…', tx.create);
      receipt.tamper = await tamperTest(contractId, agent.address, id, payload);
    }

    if (!tx.release) {
      progress('release', 'Submitting the exact committed bytes for settlement…', receipt.tamper);
      const current = await readEscrow(contractId, agent.address, id);
      check(current.value.status === 'Open', 'Escrow is already settled. Check the inspector before a new run.');
      receipt.before = await readBalance(agent.address, client.address);
      // Sandbox client covers the release fee. A wallet run never prompts for
      // a second signature, so its temporary agent pays its own network fee.
      tx.release = await releaseEscrow(contractId, agent, id, payload, wallet ? undefined : client);
    }

    progress('confirm', 'Checking settlement and the agent balance…', tx.release);
    [receipt.escrow, receipt.after] = await Promise.all([
      readEscrow(contractId, agent.address, id), readBalance(agent.address, client.address),
    ]);
    const delta = BigInt(receipt.after.stroops) - BigInt(receipt.before.stroops);
    const fee = wallet ? BigInt(tx.release.feeChargedStroops) : 0n;
    check(receipt.escrow.value.status === 'Released' && delta + fee === xlmToStroops(amountXlm),
      'The read-back did not yet match the release. Inspect the confirmed transaction.');
    receipt.agentNetXlm = stroopsToXlm(delta);
    receipt.generatedAt = new Date().toISOString();
    progress('done', `Escrow #${id} released. Agent balance +${receipt.agentNetXlm} XLM.`, receipt);
    return receipt;
  }
  return { run, receipt };
}
