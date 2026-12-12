import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Address, Keypair, Networks, StrKey, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import { HORIZON_TESTNET_URL, NATIVE_XLM_SAC, stroopsToXlm } from '../src/escrow-core.mjs';
import {
  decodeEvent, fromVal, previewHash, readEscrow, readStats, requireTestnet, retryRead,
  safeMessage, verifyDeployment,
} from '../src/soroban.mjs';

const digest = data => createHash('sha256').update(data).digest();
const json = async url => retryRead(async () => {
  const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
  assert.equal(response.status, 200, 'No record at ' + url);
  return response.json();
});

function signedBy(tx, address) {
  const key = Keypair.fromPublicKey(address);
  assert.ok(tx.signatures.some(sig => key.verify(tx.hash(), sig.signature())), 'Missing signature from ' + address);
}

// Compare the historical ledger entries themselves, independently of emitted
// events and present-day account balances. These four inner transactions are
// fee-sponsored, so every debit must equal the matching credit exactly.
function verifyMovement(proof, name, operation) {
  const id = ['create', 'release'].includes(name) ? '1' : '2';
  const lock = name === 'create' || name === 'createExpired';
  const final = proof.escrows[id].value;
  const open = { ...final, status: 'Open', settled_at: '0' };
  const principal = BigInt(final.amount);
  const party = name === 'release' ? final.agent : final.client;
  const account = {}, vault = {}, record = {};

  for (const change of operation.changes()) {
    const type = change.switch().name;
    if (!['ledgerEntryState', 'ledgerEntryUpdated', 'ledgerEntryCreated'].includes(type)) continue;
    const phase = type === 'ledgerEntryState' ? 'before' : 'after';
    const data = change.value().data();
    if (data.switch().name === 'account') {
      const entry = data.account();
      if (StrKey.encodeEd25519PublicKey(entry.accountId().ed25519()) === party) {
        account[phase] = entry.balance().toBigInt();
      }
    }
    if (data.switch().name !== 'contractData') continue;
    const entry = data.contractData();
    if (entry.key().switch().name !== 'scvVec') continue;
    const owner = Address.fromScAddress(entry.contract()).toString();
    const [kind, key] = fromVal(entry.key());
    if (owner === NATIVE_XLM_SAC && kind === 'Balance' && key === proof.contractId) {
      if (type === 'ledgerEntryCreated') vault.before = 0n;
      vault[phase] = BigInt(fromVal(entry.val()).amount);
    }
    if (owner === proof.contractId && kind === 'Escrow' && key === id) {
      const row = fromVal(entry.val());
      record[phase] = { ...row, status: row.status[0] };
    }
  }

  assert.deepEqual(record, lock ? { after: open } : { before: open, after: final });
  assert.equal(account.after - account.before, lock ? -principal : principal);
  assert.equal(vault.after - vault.before, lock ? principal : -principal);
  assert.equal(vault.after, lock ? principal : 0n);
  if (id === '1') {
    assert.deepEqual(open, proof.tamper.before.value);
    assert.deepEqual(open, proof.tamper.after.value);
  }
  if (!lock) {
    const measured = name === 'release' ? proof.release : proof.refund;
    assert.equal(measured.account, party);
    assert.equal(measured.before.stroops, account.before.toString());
    assert.equal(measured.after.stroops, account.after.toString());
    assert.equal(measured.deltaStroops, (account.after - account.before).toString());
    assert.equal(measured.deltaXlm, stroopsToXlm(principal));
  }
}

// Horizon supplies the envelope and result. Independently compare both with
// Stellar Expert and decode operation metadata, including both contracts' events.
export async function verifyTx(proof, name) {
  const tx = proof.transactions[name];
  assert.match(tx.hash, /^[0-9a-f]{64}$/);
  const [horizon, expert] = await Promise.all([
    json(HORIZON_TESTNET_URL + '/transactions/' + tx.hash),
    json('https://api.stellar.expert/explorer/testnet/tx/' + tx.hash),
  ]);
  assert.ok(horizon.successful);
  for (const record of [horizon, expert]) {
    assert.equal(record.hash, tx.hash);
    assert.equal(record.ledger, tx.ledger);
  }
  assert.equal(new Date(horizon.created_at).toISOString(), tx.createdAt);
  assert.equal(String(horizon.fee_charged), tx.feeChargedStroops);
  assert.equal(horizon.source_account, tx.sourceAccount);
  assert.equal(horizon.fee_account, tx.feeAccount);
  assert.ok(expert.body === horizon.envelope_xdr, 'Envelope mismatch between indexers');
  assert.ok(expert.result === horizon.result_xdr, 'Result mismatch between indexers');
  const outer = TransactionBuilder.fromXDR(horizon.envelope_xdr, Networks.TESTNET);
  assert.equal(outer.hash().toString('hex'), tx.hash);
  assert.equal(Boolean(outer.innerTransaction), tx.feeBump);
  const inner = outer.innerTransaction || outer;
  assert.equal(inner.source, tx.sourceAccount);
  signedBy(inner, tx.sourceAccount);
  if (tx.feeBump) {
    assert.equal(outer.feeSource, proof.accounts.deployer);
    signedBy(outer, proof.accounts.deployer);
  }
  const result = xdr.TransactionResult.fromXDR(expert.result, 'base64');
  assert.equal(result.result().switch().name, tx.feeBump ? 'txFeeBumpInnerSuccess' : 'txSuccess');
  assert.equal(result.feeCharged().toString(), tx.feeChargedStroops);
  const meta = xdr.TransactionMeta.fromXDR(expert.meta, 'base64').value();
  assert.deepEqual(fromVal(meta.sorobanMeta().returnValue()), tx.returnValue);
  assert.deepEqual(meta.operations().flatMap(op => op.events()).map(decodeEvent), tx.events);

  assert.equal(inner.operations.length, 1);
  const op = inner.operations[0];
  assert.equal(op.type, 'invokeHostFunction');
  const fn = op.func;
  if (name === 'upload') {
    assert.equal(fn.switch().name, 'hostFunctionTypeUploadContractWasm');
    assert.equal(digest(fn.value()).toString('hex'), proof.wasmHash);
  } else if (name === 'deploy') {
    assert.equal(fn.switch().name, 'hostFunctionTypeCreateContractV2');
    const create = fn.value();
    assert.equal(create.executable().wasmHash().toString('hex'), proof.wasmHash);
    assert.deepEqual(create.constructorArgs().map(fromVal), [NATIVE_XLM_SAC]);
    const preimage = create.contractIdPreimage();
    assert.equal(preimage.fromAddress().salt().toString('hex'), proof.saltHex);
    assert.equal(Address.fromScAddress(preimage.fromAddress().address()).toString(), proof.accounts.deployer);
    const id = new xdr.HashIdPreimageContractId({
      networkId: digest(Networks.TESTNET), contractIdPreimage: preimage,
    });
    const hash = digest(xdr.HashIdPreimage.envelopeTypeContractId(id).toXDR());
    assert.equal(StrKey.encodeContract(hash), proof.contractId);
  } else {
    assert.equal(fn.switch().name, 'hostFunctionTypeInvokeContract');
    const call = fn.invokeContract();
    const method = { create: 'create_escrow', createExpired: 'create_escrow',
      release: 'verify_and_release', reclaim: 'reclaim_expired' }[name];
    assert.equal(call.functionName().toString(), method);
    assert.equal(Address.fromScAddress(call.contractAddress()).toString(), proof.contractId);
    const args = call.args().map(fromVal);
    verifyMovement(proof, name, meta.operations()[0]);
    if (method === 'create_escrow') {
      const row = proof.escrows[tx.returnValue].value;
      assert.deepEqual(args, [row.client, row.agent, row.token, row.amount, row.deliverable_hash, row.deadline, row.title]);
    } else if (name === 'release') {
      assert.deepEqual(args, ['1', Buffer.from(proof.milestone.deliverable).toString('hex')]);
      assert.equal(digest(Buffer.from(args[1], 'hex')).toString('hex'), tx.returnValue);
    } else {
      assert.deepEqual(args, ['2']);
    }
  }
  return tx;
}

export async function verifyReceipt(proof) {
  await requireTestnet();
  const { contractId, accounts, wasmHash } = proof;
  const source = accounts.deployer;
  const code = await verifyDeployment(contractId, source, wasmHash);
  assert.equal(code.wasmBytes, proof.wasmBytes);
  const local = await readFile(new URL('../docs/orbit_escrow.wasm', import.meta.url));
  assert.equal(digest(local).toString('hex'), wasmHash);
  console.log('Deployed WASM verified', contractId, wasmHash);
  for (const name of Object.keys(proof.transactions)) {
    const tx = await verifyTx(proof, name);
    console.log('Horizon + Stellar Expert', name, tx.ledger, tx.hash);
  }
  for (const id of ['1', '2']) {
    const row = await readEscrow(contractId, source, id);
    assert.deepEqual(row.value, proof.escrows[id].value);
    console.log('Escrow #' + id, row.value.status, 'ledger', row.ledger);
  }
  const { value } = await previewHash(contractId, source, proof.milestone.deliverable);
  assert.equal(value, digest(proof.milestone.deliverable).toString('hex'));
  assert.equal(value, proof.milestone.sha256);
  const stats = await readStats(contractId, source);
  for (const field of Object.keys(proof.stats.value)) {
    assert.ok(BigInt(stats.value[field]) >= BigInt(proof.stats.value[field]));
  }
  console.log('Live stats at ledger', stats.ledger, stats.value);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const path = process.argv.includes('--local') ? '../.orbit-local/replay.json' : '../testnet-proofs.json';
  const proof = JSON.parse(await readFile(new URL(path, import.meta.url)));
  verifyReceipt(proof).catch(error => {
    console.error('Verification failed.', safeMessage(error));
    process.exitCode = 1;
  });
}
