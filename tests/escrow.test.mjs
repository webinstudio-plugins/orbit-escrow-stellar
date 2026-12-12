import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import {
  Account, Asset, Keypair, Networks, StrKey, TransactionBuilder, xdr,
} from '@stellar/stellar-sdk';
import {
  FRIENDBOT_URL, HORIZON_TESTNET_URL, NATIVE_XLM_SAC, SOROBAN_TESTNET_URL, TESTNET_PASSPHRASE,
  buildEscrowClaimants, formatXlmAmount, hexToBytes, parseHorizonTransaction, parseSorobanRpcResponse,
  querySorobanTelemetry, sha256Hex, stroopsToXlm, verifyDeliverable, xlmToStroops,
} from '../src/escrow-core.mjs';
import {
  ContractError, EXPERT, afterDeadline, bytesVal, createOperation, decodeEvent, fromVal, idVal, network,
  previewHash, readBalance, readEscrow, readStats, requireEvent, requireTestnet, safeMessage, submit,
  verifyDeployment, view,
} from '../src/soroban.mjs';
import { verifyTx } from '../scripts/verify-testnet.mjs';
import { connectFreighter } from '../src/freighter.mjs';
import { createRun, validateInputs, validatePublicText } from '../src/run-session.mjs';

const root = new URL('../', import.meta.url);
const read = (path, encoding) => readFile(new URL(path, root), encoding);
const text = path => read(path, 'utf8');
const proof = JSON.parse(await text('testnet-proofs.json'));
const { contractId, accounts, transactions: tx, escrows, milestone } = proof;
const source = accounts.deployer;
const wasm = await read('docs/orbit_escrow.wasm');
const sha = input => createHash('sha256').update(input).digest('hex');
const base = {
  title: milestone.title, amount: '50', payload: milestone.deliverable, seconds: 3600,
};

test('Web Crypto matches the SHA-256 known-answer vector and arbitrary bytes', async () => {
  assert.equal(await sha256Hex('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  for (const value of ['', 'π · 작업 완료', Uint8Array.of(0, 10, 255)]) assert.equal(await sha256Hex(value), sha(value));
});

test('32-byte commitment encoding is reversible and strict', () => {
  assert.equal(hexToBytes(milestone.sha256).length, 32);
  assert.equal(fromVal(bytesVal(hexToBytes(milestone.sha256))), milestone.sha256);
  for (const bad of ['00', 'g'.repeat(64), '0'.repeat(65)]) assert.throws(() => hexToBytes(bad));
});

test('a single whitespace byte changes the exact UTF-8 preimage', async () => {
  assert.ok((await verifyDeliverable(milestone.deliverable, milestone.sha256)).valid);
  const bad = await verifyDeliverable(milestone.deliverable + ' ', milestone.sha256);
  assert.ok(!bad.valid);
  assert.equal(bad.actualSha256, proof.tamper.tamperedSha256);
});

test('amount conversion preserves every stroop up to the native signed 64-bit limit', () => {
  assert.equal(formatXlmAmount(50), '50.0000000');
  assert.equal(formatXlmAmount('12.5'), '12.5000000');
  assert.equal(xlmToStroops('0.0000001'), 1n);
  assert.equal(stroopsToXlm(-1n), '-0.0000001');
  assert.equal(xlmToStroops('922337203685.4775807'), 9223372036854775807n);
  assert.equal(stroopsToXlm(xlmToStroops('900719925.4740993')), '900719925.4740993');
});

test('negative, empty, rounded, scientific and overflowing XLM inputs are refused', () => {
  for (const bad of [0, -1, '', '0.00000001', '922337203685.4775808', '1e3', '+1', Infinity, NaN]) {
    assert.throws(() => formatXlmAmount(bad), /Invalid XLM/);
  }
});

test('u64 escrow IDs do not pass through floating point', () => {
  assert.equal(fromVal(idVal('18446744073709551615')), '18446744073709551615');
  for (const bad of ['0', '01', '18446744073709551616', '-2', '4.2', '2e2', '']) assert.throws(() => idVal(bad));
});

test('the classic v1 predicate helper has distinct complementary claimants', () => {
  const { claimants } = buildEscrowClaimants(accounts.client, accounts.agent, 1800000000);
  assert.equal(claimants[0].predicate.absBefore().toBigInt(), 1800000000n);
  assert.equal(claimants[1].predicate.switch().name, 'claimPredicateNot');
  assert.equal(claimants[1].predicate.notPredicate().absBefore().toBigInt(), 1800000000n);
  assert.throws(() => buildEscrowClaimants(accounts.client, accounts.client, 1), /distinct/);
  assert.throws(() => buildEscrowClaimants(accounts.client, accounts.agent, -1), /deadline/);
});

test('JSON-RPC and Horizon parsers reject malformed records', () => {
  assert.equal(parseSorobanRpcResponse({ result: 0 }), 0);
  assert.throws(() => parseSorobanRpcResponse({ error: { code: -32601, message: 'Missing' } }), /-32601/);
  assert.throws(() => parseSorobanRpcResponse({}), /missing result/);
  assert.throws(() => parseHorizonTransaction({}), /Invalid/);
  assert.equal(parseHorizonTransaction({ hash: tx.deploy.hash }).explorerUrl, tx.deploy.explorerUrl);
});

test('every network and native token constant is Testnet-specific', () => {
  assert.equal(FRIENDBOT_URL, 'https://friendbot.stellar.org');
  assert.equal(HORIZON_TESTNET_URL, 'https://horizon-testnet.stellar.org');
  assert.equal(SOROBAN_TESTNET_URL, 'https://soroban-testnet.stellar.org');
  assert.equal(TESTNET_PASSPHRASE, Networks.TESTNET);
  assert.equal(NATIVE_XLM_SAC, Asset.native().contractId(Networks.TESTNET));
  assert.equal(proof.nativeXlmSac, NATIVE_XLM_SAC);
  assert.equal(proof.networkPassphrase, TESTNET_PASSPHRASE);
  assert.equal(proof.sorobanUrl, SOROBAN_TESTNET_URL);
  assert.equal(proof.horizonUrl, HORIZON_TESTNET_URL);
});

test('the public demo rejects private keys and bounds UTF-8 payloads, deadlines and amounts', () => {
  const invalidSeed = 'S' + 'A'.repeat(55);
  assert.throws(() => validatePublicText(invalidSeed), /private keys/);
  assert.equal(safeMessage(new Error(invalidSeed)), '[redacted]');
  for (const override of [
    { payload: ' ' }, { payload: '☀'.repeat(1400) }, { title: invalidSeed },
    { amount: '5000.0000001' }, { seconds: 0 }, { title: 'a'.repeat(121) },
  ]) assert.throws(() => validateInputs({ ...base, ...override }));
  assert.equal(validateInputs(base).amountXlm, '50.0000000');
  const short = { ...base, seconds: 12 };
  assert.equal(createRun(proof, short, null, () => {}).receipt.outcome, 'refund');
  assert.throws(() => createRun(proof, short, { address: accounts.client }, () => {}), /sandbox wallets only/);
  assert.equal(createRun(proof, base, null, () => {}).receipt.outcome, 'release');
});

test('the Soroban create operation serializes the exact seven Rust arguments', () => {
  const details = { ...milestone, client: accounts.client, agent: accounts.agent };
  const op = createOperation(contractId, details);
  const call = op.body().invokeHostFunctionOp().hostFunction().invokeContract();
  assert.equal(call.functionName().toString(), 'create_escrow');
  assert.deepEqual(call.args().map(value => value.switch().name), [
    'scvAddress', 'scvAddress', 'scvAddress', 'scvI128', 'scvBytes', 'scvU64', 'scvString',
  ]);
  assert.deepEqual(call.args().map(fromVal), [accounts.client, accounts.agent, NATIVE_XLM_SAC, '500000000',
    milestone.sha256, String(milestone.deadline), milestone.title]);
  assert.throws(() => createOperation(contractId, { ...details, agent: accounts.client }), /distinct/);
});

test('contract errors distinguish a true hash mismatch from other faults', () => {
  const rejection = new ContractError(proof.tamper.diagnostic, proof.tamper.ledger);
  assert.equal(rejection.errorName, 'HashMismatch');
  assert.equal(rejection.code, 8);
  assert.equal(new ContractError('Error(Contract, #5)').errorName, 'AlreadySettled');
  for (const error of ['Error(Auth, #8)', 'timeout', 'Error(Contract, #80)']) {
    assert.notEqual(new ContractError(error).errorName, 'HashMismatch');
  }
});

test('Rust sources use SDK 22, typed storage and host SHA-256 before release', async () => {
  const rust = await text('contracts/orbit-escrow/src/lib.rs');
  const cargo = await text('contracts/orbit-escrow/Cargo.toml');
  assert.match(cargo, /soroban-sdk = "=22\./);
  assert.match(rust, /env\.crypto\(\)\.sha256\(&deliverable_payload\)\.into\(\)/);
  assert.ok(rust.indexOf('if computed != escrow.deliverable_hash') < rust.indexOf('settle(&env, escrow, Status::Released)'));
  for (const part of ['client.require_auth()', 'agent.require_auth()', '.extend_ttl(', '.persistent()',
    'token::Client::new', 'HashMismatch = 8']) assert.ok(rust.includes(part));
  const suite = await text('contracts/orbit-escrow/src/test.rs');
  assert.ok(suite.match(/#\[test\]/g).length >= 20);
});

test('compiled WASM is valid, below 64 KiB and exports the full contract ABI', () => {
  assert.ok(wasm.byteLength > 0 && wasm.byteLength < 65536);
  assert.ok(WebAssembly.validate(wasm));
  const mod = new WebAssembly.Module(wasm);
  const names = WebAssembly.Module.exports(mod).map(item => item.name);
  for (const name of ['__constructor', 'create_escrow', 'verify_and_release', 'reclaim_expired',
    'get_escrow', 'get_stats', 'verify_hash_preview', 'get_token']) assert.ok(names.includes(name), name);
  assert.ok(WebAssembly.Module.customSections(mod, 'contractspecv0').length);
  assert.equal(sha(wasm), proof.wasmHash);
  assert.equal(wasm.byteLength, proof.wasmBytes);
});

test('the downloadable WASM matches the Actions artifact when present', async () => {
  const artifact = await read('contracts/orbit-escrow/target/orbit_escrow.wasm').catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return null;
  });
  if (artifact) assert.ok(artifact.equals(wasm));
  const ci = await text('.github/workflows/soroban-ci.yml');
  for (const step of ['cargo test --locked', 'cargo build --release --target wasm32v1-none',
    'actions/upload-artifact@', 'cmp target/wasm32v1-none/release/orbit_escrow.wasm']) assert.ok(ci.includes(step));
});

test('root and published receipts are byte-identical and identify the same deployment', async () => {
  assert.ok((await read('testnet-proofs.json')).equals(await read('docs/testnet-proofs.json')));
  assert.ok(StrKey.isValidContract(contractId));
  assert.equal(proof.contractUrl, EXPERT + '/contract/' + contractId);
  assert.equal(tx.upload.returnValue, proof.wasmHash);
  assert.equal(tx.deploy.returnValue, contractId);
  assert.equal(new Set(Object.values(accounts)).size, 3);
  for (const account of Object.values(accounts)) assert.ok(StrKey.isValidEd25519PublicKey(account));
});

test('six unique confirmed transactions, no fictional tamper transaction', () => {
  assert.deepEqual(Object.keys(tx).sort(), ['create', 'createExpired', 'deploy', 'reclaim', 'release', 'upload']);
  assert.equal(new Set(Object.values(tx).map(t => t.hash)).size, 6);
  for (const record of Object.values(tx)) {
    assert.equal(record.successful, true);
    assert.equal(record.explorerUrl, EXPERT + '/tx/' + record.hash);
    assert.equal(record.horizonUrl, HORIZON_TESTNET_URL + '/transactions/' + record.hash);
    assert.equal(record.feeAccount, accounts.deployer);
    assert.match(record.hash, /^[0-9a-f]{64}$/);
  }
  assert.equal(proof.tamper.submitted, false);
  assert.equal(proof.tamper.method, 'simulateTransaction');
  assert.ok(!proof.tamper.hash);
});

test('recorded simulation preserved the full open escrow and vault balance', () => {
  const { tamper, vault } = proof;
  assert.equal(tamper.before.value.status, 'Open');
  assert.deepEqual(tamper.before.value, tamper.after.value);
  assert.equal(tamper.before.value.deliverable_hash, milestone.sha256);
  assert.equal(tamper.error, 'OrbitError::HashMismatch');
  assert.equal(vault.locked.stroops, '500000000');
  assert.equal(vault.stillLocked.stroops, vault.locked.stroops);
  assert.equal(tamper.before.value.settled_at, '0');
});

test('receipt shows exact fee-sponsored agent and client balance deltas', () => {
  for (const [delta, who, amount, signed] of [
    [proof.release, accounts.agent, 500000000n, tx.release],
    [proof.refund, accounts.client, 150000000n, tx.reclaim],
  ]) {
    assert.ok(signed.feeBump);
    assert.equal(signed.sourceAccount, who);
    assert.equal(delta.account, who);
    assert.equal(BigInt(delta.after.stroops) - BigInt(delta.before.stroops), amount);
    assert.equal(xlmToStroops(delta.deltaXlm), amount);
    assert.equal(BigInt(delta.deltaStroops), amount);
    assert.equal(delta.horizonXlm, delta.after.xlm);
  }
});

test('the 12-second refund window and inclusive release boundary are respected', () => {
  const one = escrows['1'].value, two = escrows['2'].value;
  assert.equal(one.status, 'Released');
  assert.equal(two.status, 'Reclaimed');
  assert.equal(Number(two.deadline) - Number(proof.expiry.baseCloseTime), 12);
  assert.ok(Number(proof.expiry.eligible.closeTime) > Number(two.deadline));
  assert.ok(BigInt(one.settled_at) <= BigInt(one.deadline));
  assert.ok(BigInt(two.settled_at) > BigInt(two.deadline));
  assert.equal(new Date(Number(two.settled_at) * 1000).toISOString(), tx.reclaim.createdAt);
  assert.equal(new Date(Number(one.settled_at) * 1000).toISOString(), tx.release.createdAt);
  assert.equal(tx.reclaim.returnValue, two.amount);
});

test('principal accounting in the deployment snapshot is exact', () => {
  assert.deepEqual(proof.stats.value, {
    total_created: '2', total_locked_stroops: '0',
    total_released_stroops: '500000000', total_reclaimed_stroops: '150000000',
  });
  assert.equal(proof.vault.refundLocked.stroops, '150000000');
  assert.equal(proof.vault.final.stroops, '0');
});

test('every Orbit event matches raw contract-event XDR and its paired native SAC transfer', () => {
  for (const [record, id, kind, from, to] of [
    [tx.create, '1', 'created', accounts.client, contractId],
    [tx.release, '1', 'released', contractId, accounts.agent],
    [tx.createExpired, '2', 'created', accounts.client, contractId],
    [tx.reclaim, '2', 'reclaimed', contractId, accounts.client],
  ]) {
    for (const event of record.events) assert.deepEqual(decodeEvent(xdr.ContractEvent.fromXDR(event.xdr, 'base64')), event);
    const orbit = requireEvent(record, contractId, kind);
    assert.equal(orbit.data[0], id);
    const transfer = record.events.find(event => event.contractId === NATIVE_XLM_SAC);
    assert.deepEqual(transfer.topics, ['transfer', from, to, 'native']);
    assert.equal(transfer.data, escrows[id].value.amount);
  }
  const evidence = requireEvent(tx.release, contractId, 'released');
  assert.deepEqual(evidence.data, ['1', accounts.agent, '500000000', milestone.sha256]);
});

function interruptedLock(t) {
  const op = createOperation(contractId, { ...milestone, client: accounts.client, agent: accounts.agent });
  const client = { address: accounts.client, sign: () => assert.fail('Unexpected second signature') };
  const payer = { address: accounts.deployer };
  const pending = {
    hash: tx.create.hash, sourceAccount: client.address, feeAccount: payer.address,
    operationHash: sha(op.toXDR()), maxTime: 2000, firstLedger: 100,
  };
  t.mock.method(network, 'getAccount', () => assert.fail('Unexpected new transaction'));
  t.mock.method(network, 'sendTransaction', () => assert.fail('Unexpected resubmission'));
  return { op, client, payer, tracker: { pending } };
}

test('an interrupted lock resumes by hash without signing or submitting another transaction', async t => {
  const { op, client, payer, tracker } = interruptedLock(t);
  t.mock.method(network, 'getTransaction', async hash => {
    assert.equal(hash, tx.create.hash);
    return {
      status: 'SUCCESS', txHash: hash, returnValue: idVal(1), ledger: tx.create.ledger,
      createdAt: Date.parse(tx.create.createdAt) / 1000, feeBump: true,
      resultXdr: { feeCharged: () => tx.create.feeChargedStroops },
      events: { contractEventsXdr: [tx.create.events.map(event => xdr.ContractEvent.fromXDR(event.xdr, 'base64'))] },
    };
  });
  const confirmed = await submit(client, op, payer, tracker);
  assert.equal(confirmed.hash, tx.create.hash);
  assert.equal(confirmed.returnValue, '1');
  assert.deepEqual(confirmed.events, tx.create.events);
  assert.equal(tracker.pending, undefined);
});

test('an unresolved transaction cannot be replaced by different terms or a different signer', async t => {
  const { client, op, payer, tracker } = interruptedLock(t);
  const changed = createOperation(contractId, {
    ...milestone, amountXlm: '51', client: accounts.client, agent: accounts.agent,
  });
  await assert.rejects(submit(client, changed, payer, tracker), /different transaction/);
  await assert.rejects(submit({ address: accounts.agent }, op, payer, tracker), /different transaction/);
  await assert.rejects(submit(client, op, undefined, tracker), /different transaction/);
  assert.equal(tracker.pending.hash, tx.create.hash);
});

test('only definitive failure or expiry with full RPC history clears a missing submission', async t => {
  const { client, op, payer, tracker } = interruptedLock(t);
  const first = tracker.pending;
  const replies = [
    { status: 'NOT_FOUND', latestLedgerCloseTime: 2010, oldestLedger: 101 },
    { status: 'NOT_FOUND', latestLedgerCloseTime: 2010, oldestLedger: 99 },
    { status: 'FAILED' },
  ];
  t.mock.method(network, 'getTransaction', async hash => {
    assert.equal(hash, first.hash);
    return { ...replies.shift(), txHash: hash };
  });
  await assert.rejects(submit(client, op, payer, tracker), /expired without inclusion/);
  assert.equal(replies.length, 1);
  assert.equal(tracker.pending, undefined);
  tracker.pending = first;
  await assert.rejects(submit(client, op, payer, tracker), /transaction failed/);
  assert.equal(tracker.pending, undefined);
});

test('the refund runner waits through a ledger exactly at the deadline', async t => {
  const ledgers = [{ sequence: 19, closeTime: '2000' }, { sequence: 20, closeTime: '2005' }];
  t.mock.method(network, 'getLatestLedger', async () => ledgers.shift());
  const observations = [];
  const eligible = await afterDeadline(2000, (...args) => observations.push(args));
  assert.deepEqual(observations, [[19, 0]]);
  assert.deepEqual(eligible, { sequence: 20, closeTime: '2005' });
});

function walletFixture() {
  const key = Keypair.random();
  const address = key.publicKey();
  const draft = new TransactionBuilder(new Account(address, '0'), {
    networkPassphrase: Networks.TESTNET, fee: '100',
  }).addOperation(createOperation(contractId, { ...milestone, client: address, agent: accounts.agent })).setTimeout(90).build();
  const api = {
    isConnected: async () => ({ isConnected: true }),
    requestAccess: async () => ({ address }),
    getAddress: async () => ({ address }),
    getNetwork: async () => ({ networkPassphrase: Networks.TESTNET }),
    async signTransaction(envelope, options) {
      assert.equal(options.networkPassphrase, Networks.TESTNET);
      assert.equal(options.address, address);
      const parsed = TransactionBuilder.fromXDR(envelope, options.networkPassphrase);
      parsed.sign(key);
      return { signedTxXdr: parsed.toXDR(), signerAddress: address };
    },
  };
  return { address, draft, api };
}

test('Freighter bridge signs only the requested Testnet envelope with the connected account', async () => {
  const { address, draft, api } = walletFixture();
  const wallet = await connectFreighter(api);
  assert.equal(wallet.address, address);
  const signed = await wallet.sign(draft);
  assert.deepEqual(signed.hash(), draft.hash());
  assert.ok(Keypair.fromPublicKey(address).verify(signed.hash(), signed.signatures[0].signature()));
});

test('wallet fallback handles absent, declined and falsely detected extensions', async () => {
  await assert.rejects(connectFreighter(), /not detected/);
  await assert.rejects(connectFreighter({ isConnected: async () => ({ isConnected: {} }) }), /not detected/);
  const { api } = walletFixture();
  api.requestAccess = async () => ({ error: { message: 'Rejected' } });
  await assert.rejects(connectFreighter(api), /declined/);
});

test('wrong network, a mid-run switch and a changed account stop signing', async () => {
  const { draft, api } = walletFixture();
  const wallet = await connectFreighter(api);
  const testnet = api.getNetwork;
  api.getNetwork = async () => ({ networkPassphrase: Networks.PUBLIC });
  await assert.rejects(connectFreighter(api), /Testnet/);
  await assert.rejects(wallet.sign(draft), /Testnet/);
  api.getNetwork = testnet;
  api.getAddress = async () => ({ address: source });
  await assert.rejects(wallet.sign(draft), /account changed/);
});

test('unsigned or substituted transactions returned from the extension are rejected', async () => {
  const { draft, api } = walletFixture();
  const wallet = await connectFreighter(api);
  api.signTransaction = async () => ({ signedTxXdr: draft.toXDR() });
  await assert.rejects(wallet.sign(draft), /Missing signature/);
  api.signTransaction = async () => ({ signedTxXdr: walletFixture().draft.toXDR() });
  await assert.rejects(wallet.sign(draft), /different transaction/);
});

test('the published page uses local assets and a Testnet-only connection policy', async () => {
  const page = await text('docs/index.html');
  assert.ok(page.includes('Content-Security-Policy'));
  assert.ok(page.includes('https://soroban-testnet.stellar.org'));
  assert.ok(!page.includes('unsafe-eval') && !page.includes('unsafe-inline'));
  for (const link of page.matchAll(/(?:src|href)="\.\/([^"]+)"/g)) {
    assert.ok((await read('docs/' + link[1])).length > 0);
  }
  for (const id of ['runner', 'inspector', 'transactions', 'architecture', 'contract-id', 'freighter-mode']) {
    assert.ok(page.includes('id="' + id + '"'));
  }
  assert.ok(!page.includes('id="freighter"'), 'Named elements must not shadow the Freighter bridge.');
});

test('production bundle is reproducible, includes the deployed ID and excludes legacy code and TOML', async () => {
  const bundle = await read('docs/app.bundle.js');
  const built = await build({
    absWorkingDir: fileURLToPath(root), entryPoints: ['docs/app-src.js'], outfile: 'docs/app.bundle.js',
    format: 'iife', platform: 'browser', inject: ['src/browser-buffer.mjs'],
    bundle: true, minify: true, write: false, metafile: true,
  });
  assert.ok(bundle.equals(built.outputFiles[0].contents), 'Run npm run build and commit the new bundle.');
  const sources = Object.keys(built.metafile.inputs);
  assert.ok(sources.some(name => name.includes('@stellar/stellar-sdk/lib/rpc/')));
  assert.ok(sources.some(name => name.includes('@stellar/freighter-api/')));
  assert.ok(!sources.some(name => name.includes('/toml/') || name.endsWith('/classic.mjs')));
  assert.ok(bundle.length < 800000 && bundle.includes(contractId) && bundle.includes('verify_and_release'));
});

test('no Stellar seed patterns in tracked or unignored files, including WASM and the production bundle', async () => {
  const files = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], {
    cwd: root, encoding: 'utf8',
  }).split('\0').filter(Boolean);
  assert.ok(files.includes('docs/app.bundle.js') && files.includes('docs/orbit_escrow.wasm'));
  const bad = [];
  for (const path of files) {
    const data = await readFile(fileURLToPath(root) + path);
    if (/S[A-Z2-7]{55}/.test(data.toString('latin1'))) bad.push(path);
  }
  assert.deepEqual(bad, [], 'A project file contains a potential Stellar seed.');
  assert.ok(!files.some(path => /\.(mp4|mp3)$|(^|\/)frame_[^/]*\.png$/i.test(path)));
});

test('browser, deployer and archived classic runner never export private key material', async () => {
  for (const file of ['docs/app-src.js', 'src/soroban.mjs', 'src/freighter.mjs', 'src/classic.mjs',
    'src/run-session.mjs', 'scripts/deploy-soroban-testnet.mjs', 'scripts/run-testnet-proof.mjs']) {
    assert.ok(!/\.secret\(|rawSecretKey|fromSecret\(|localStorage|sessionStorage|indexedDB/.test(await text(file)), file);
  }
});

test('live Testnet RPC identifies the network, protocol and ledger', async () => {
  const info = await requireTestnet();
  const telemetry = await querySorobanTelemetry();
  assert.equal(telemetry.health.status, 'healthy');
  assert.equal(telemetry.latestLedger.protocolVersion, info.protocolVersion);
  assert.ok(telemetry.latestLedger.sequence >= tx.reclaim.ledger);
});

test('live contract code is byte-identical to the published artifact and bound to native XLM', async () => {
  const deployment = await verifyDeployment(contractId, source, sha(wasm));
  assert.equal(deployment.wasmBytes, wasm.length);
  assert.equal(deployment.nativeXlmSac, NATIVE_XLM_SAC);
});

test('live get_stats preserves all historic totals and reports nonnegative outstanding principal', async () => {
  const { ledger, value } = await readStats(contractId, source);
  assert.ok(ledger >= proof.stats.ledger);
  for (const [key, minimum] of Object.entries(proof.stats.value)) assert.ok(BigInt(value[key]) >= BigInt(minimum), key);
  const vault = await readBalance(contractId, source);
  // The public vault can also receive direct transfers. Compare only the same ledger.
  if (vault.ledger === ledger) assert.ok(BigInt(vault.stroops) >= BigInt(value.total_locked_stroops));
});

for (const id of ['1', '2']) {
  test('live get_escrow(' + id + ') matches every field of the immutable settlement', async () => {
    const state = await readEscrow(contractId, source, id);
    assert.ok(state.ledger >= tx.reclaim.ledger);
    assert.deepEqual(state.value, escrows[id].value);
  });
}

test('live verify_hash_preview agrees with independent Node SHA-256 on JSON, whitespace and binary', async () => {
  for (const payload of [milestone.deliverable, milestone.deliverable + ' ', Uint8Array.of(0, 255, 2, 10)]) {
    const result = await previewHash(contractId, source, payload);
    assert.equal(result.value, sha(payload));
  }
});

test('live simulations reject duplicate settlement attempts and a nonexistent ID', async () => {
  await assert.rejects(view(contractId, accounts.agent, 'verify_and_release', idVal('1'), bytesVal(milestone.deliverable)),
    { errorName: 'AlreadySettled' });
  await assert.rejects(view(contractId, accounts.client, 'reclaim_expired', idVal('2')), { errorName: 'AlreadySettled' });
  await assert.rejects(readEscrow(contractId, source, '18446744073709551615'), { errorName: 'NotFound' });
});

for (const name of ['upload', 'deploy', 'create', 'release', 'createExpired', 'reclaim']) {
  test('live Horizon and Stellar Expert agree on the signed ' + name + ' envelope, result and events',
    { timeout: 120000 }, async () => { await verifyTx(proof, name); });
}
