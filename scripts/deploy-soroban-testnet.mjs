import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { Address, Operation } from '@stellar/stellar-sdk';
import {
  HORIZON_TESTNET_URL, NATIVE_XLM_SAC, SOROBAN_TESTNET_URL, TESTNET_PASSPHRASE,
  querySorobanTelemetry, stroopsToXlm, xlmToStroops,
} from '../src/escrow-core.mjs';
import {
  EXPERT, addressVal, createEscrow, horizonTx, makeFundedSigner, network, previewHash,
  readBalance, readEscrow, readStats, reclaimEscrow, releaseEscrow, requireTestnet,
  retryRead, safeMessage, sleep, submit, tamperTest, verifyDeployment,
} from '../src/soroban.mjs';

const root = new URL('../', import.meta.url);
const localOnly = process.argv.includes('--local');
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const report = (action, tx) => console.log(action, tx.hash, 'ledger', tx.ledger);
const latest = () => retryRead(() => network.getLatestLedger());

async function afterDeadline(deadline) {
  const cutoff = Date.now() + 90000;
  while (Date.now() < cutoff) {
    const { sequence, closeTime } = await latest();
    if (Number(closeTime) > deadline) return { sequence, closeTime };
    await sleep(1800);
  }
  throw new Error('No ledger closed after the refund deadline.');
}

async function horizonBalance(address) {
  return retryRead(async () => {
    const res = await fetch(`${HORIZON_TESTNET_URL}/accounts/${address}`, { signal: AbortSignal.timeout(15000) });
    assert.ok(res.ok, 'Horizon balance query failed');
    const { balances } = await res.json();
    return balances.find(item => item.asset_type === 'native').balance;
  });
}

async function measure(account, source, expected, settle) {
  const before = await readBalance(account, source);
  const tx = await settle();
  const after = await readBalance(account, source);
  const delta = BigInt(after.stroops) - BigInt(before.stroops);
  assert.equal(delta, xlmToStroops(expected));
  assert.equal(tx.feeBump, true);
  assert.equal(tx.feeAccount, source);
  assert.equal(tx.sourceAccount, account);
  const horizonXlm = await retryRead(async () => {
    const balance = await horizonBalance(account);
    assert.equal(balance, after.xlm);
    return balance;
  });
  const proof = { account, before, after, deltaStroops: String(delta), deltaXlm: stroopsToXlm(delta), horizonXlm };
  return { tx, proof };
}

async function run() {
  const path = new URL('contracts/orbit-escrow/target/orbit_escrow.wasm', root);
  const published = await readFile(new URL('docs/orbit_escrow.wasm', root));
  const wasm = await readFile(path).catch(error => {
    if (error.code === 'ENOENT') return published;
    throw error;
  });
  assert.ok(WebAssembly.validate(wasm) && wasm.length < 65536, 'Invalid WASM artifact');
  const wasmHash = digest(wasm);
  assert.equal(wasmHash, digest(published), 'CI artifact differs from Pages download');
  await requireTestnet();

  console.log('Funding three ephemeral Testnet accounts via Friendbot');
  const [deployer, client, agent] = await Promise.all([makeFundedSigner(), makeFundedSigner(), makeFundedSigner()]);
  const source = deployer.address;
  const accounts = { deployer: source, client: client.address, agent: agent.address };
  const upload = await submit(deployer, Operation.uploadContractWasm({ wasm }));
  assert.equal(upload.returnValue, wasmHash);
  report('Upload', upload);

  const salt = randomBytes(32);
  const deploy = await submit(deployer, Operation.createCustomContract({
    address: new Address(source), wasmHash: Buffer.from(wasmHash, 'hex'), salt,
    constructorArgs: [addressVal(NATIVE_XLM_SAC)],
  }));
  const contractId = deploy.returnValue;
  report('Deploy', deploy);
  console.log('Testnet contract', contractId);
  const deployment = await verifyDeployment(contractId, source, wasmHash);
  assert.equal(deployment.wasmBytes, wasm.length);

  // The exact UTF-8 text, including whitespace, is the committed work product.
  const deliverable = JSON.stringify({
    milestone: 'ORBIT-001',
    title: 'December invoice reconciliation',
    currency: 'XLM',
    invoices: [{ id: 'INV-041', paidStroops: '320000000' }, { id: 'INV-042', paidStroops: '180000000' }],
    totalPaidStroops: '500000000',
    outstandingStroops: '0',
  }, null, 2);
  const sha256 = digest(deliverable);
  const preview = await previewHash(contractId, source, deliverable);
  assert.equal(preview.value, sha256);
  const first = {
    amountXlm: '50.0000000', title: 'December invoice reconciliation',
    sha256, deadline: Number((await latest()).closeTime) + 3600,
  };
  const create = await createEscrow(contractId, client, agent, first, deployer);
  report('A · Lock 50 XLM', create);
  assert.equal(create.returnValue, '1');
  const locked = await readBalance(contractId, source);
  assert.equal(locked.stroops, '500000000');

  const tamper = await tamperTest(contractId, agent.address, '1', deliverable);
  const stillLocked = await readBalance(contractId, source);
  assert.equal(stillLocked.stroops, locked.stroops);
  assert.equal(tamper.after.value.status, 'Open');
  console.log('B · Rejected by WASM simulation', tamper.error, 'ledger', tamper.ledger, 'vault', stillLocked.xlm);

  // The deployer pays network fees via fee-bump envelopes. The agent and client
  // sign their own inner operations. Therefore the deltas are exact, net of fees.
  const release = await measure(agent.address, source, '50', () =>
    releaseEscrow(contractId, agent, '1', deliverable, deployer));
  assert.equal(release.tx.returnValue, sha256);
  report('C · Agent +' + release.proof.deltaXlm + ' XLM', release.tx);

  const secondPayload = JSON.stringify({ milestone: 'ORBIT-002', title: 'Follow-up audit' });
  const clock = await latest();
  const second = {
    amountXlm: '15.0000000', title: 'Follow-up audit',
    sha256: digest(secondPayload), deadline: Number(clock.closeTime) + 12,
  };
  const createExpired = await createEscrow(contractId, client, agent, second, deployer);
  report('D · Lock 15 XLM', createExpired);
  assert.equal(createExpired.returnValue, '2');
  const refundLocked = await readBalance(contractId, source);
  assert.equal(refundLocked.stroops, '150000000');
  const eligible = await afterDeadline(second.deadline);
  const refund = await measure(client.address, source, '15', () =>
    reclaimEscrow(contractId, client, '2', deployer));
  assert.equal(refund.tx.returnValue, '150000000');
  report('D · Client +' + refund.proof.deltaXlm + ' XLM', refund.tx);

  const transactions = { upload, deploy, create, release: release.tx, createExpired, reclaim: refund.tx };
  const [stats, one, two, finalVault, telemetry] = await Promise.all([
    readStats(contractId, source), readEscrow(contractId, source, '1'), readEscrow(contractId, source, '2'),
    readBalance(contractId, source), retryRead(() => querySorobanTelemetry()),
  ]);
  assert.equal(one.value.status, 'Released');
  assert.equal(two.value.status, 'Reclaimed');
  assert.ok(BigInt(one.value.settled_at) <= BigInt(one.value.deadline));
  assert.ok(BigInt(two.value.settled_at) > BigInt(two.value.deadline));
  assert.equal(finalVault.stroops, '0');
  assert.deepEqual(stats.value, {
    total_created: '2', total_locked_stroops: '0',
    total_released_stroops: '500000000', total_reclaimed_stroops: '150000000',
  });
  for (const tx of Object.values(transactions)) {
    const confirmation = await horizonTx(tx.hash);
    assert.equal(confirmation.ledger, tx.ledger);
    assert.equal(confirmation.sourceAccount, tx.sourceAccount);
    assert.equal(String(confirmation.feeChargedStroops), tx.feeChargedStroops);
    tx.horizonUrl = `${HORIZON_TESTNET_URL}/transactions/${tx.hash}`;
  }

  const receipt = {
    protocol: 'OrbitEscrow', version: '2.0.0', network: 'Stellar Testnet', networkPassphrase: TESTNET_PASSPHRASE,
    horizonUrl: HORIZON_TESTNET_URL, sorobanUrl: SOROBAN_TESTNET_URL, ...deployment,
    contractUrl: `${EXPERT}/contract/${contractId}`, saltHex: salt.toString('hex'),
    accounts, transactions, milestone: { ...first, deliverable, preview },
    tamper, release: release.proof, refund: refund.proof,
    expiry: { ...second, deliverable: secondPayload, baseLedger: clock.sequence, baseCloseTime: clock.closeTime, eligible },
    vault: { locked, stillLocked, refundLocked, final: finalVault },
    stats, escrows: { '1': one, '2': two }, telemetry, generatedAt: new Date().toISOString(),
  };
  const json = JSON.stringify(receipt, null, 2) + '\n';
  assert.ok(!/S[A-Z2-7]{55}/.test(json), 'Receipt failed secret scan');
  const files = localOnly ? ['.orbit-local/replay.json'] : ['testnet-proofs.json', 'docs/testnet-proofs.json'];
  if (localOnly) await mkdir(new URL('.orbit-local/', root), { recursive: true });
  for (const name of files) await writeFile(new URL(name, root), json, 'utf8');
  console.log('Verified six Horizon transactions. Saved', files.join(' and '));
}

run().catch(error => {
  console.error('Testnet proof stopped.', safeMessage(error));
  const frame = error.stack?.split('\n').find(line => line.includes(' at ') && line.includes('.mjs:'));
  if (frame) console.error(safeMessage({ message: frame }));
  process.exitCode = 1;
});
