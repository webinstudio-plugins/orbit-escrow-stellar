import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Horizon, Keypair } from '@stellar/stellar-sdk';
import {
  FRIENDBOT_URL,
  HORIZON_TESTNET_URL,
  NATIVE_XLM_SAC,
  SOROBAN_TESTNET_URL,
  TESTNET_PASSPHRASE,
  buildEscrowClaimants,
  formatXlmAmount,
  hexToBytes,
  parseHorizonTransaction,
  parseSorobanRpcResponse,
  querySorobanTelemetry,
  sha256Hex,
  verifyDeliverable,
} from '../src/escrow-core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

test('1. sha256Hex computes canonical lowercase 64-char NIST digest', async () => {
  const abcDigest = await sha256Hex('abc');
  assert.equal(abcDigest.length, 64);
  assert.match(abcDigest, /^[0-9a-f]{64}$/);
  assert.equal(
    abcDigest,
    'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
  );
});

test('2. hexToBytes converts 64-char hex to 32-byte Uint8Array and rejects invalid input', async () => {
  const digest = await sha256Hex('stellar-full-orbit');
  const bytes = hexToBytes(digest);
  assert.ok(bytes instanceof Uint8Array);
  assert.equal(bytes.length, 32);
  assert.throws(() => hexToBytes('not-hex'), /Expected 64-char hex/);
});

test('3. formatXlmAmount enforces 7-decimal stroop formatting and positive values', () => {
  assert.equal(formatXlmAmount(50), '50.0000000');
  assert.equal(formatXlmAmount('12.5'), '12.5000000');
  assert.throws(() => formatXlmAmount(0), /Invalid XLM escrow amount/);
  assert.throws(() => formatXlmAmount(-10), /Invalid XLM escrow amount/);
});

test('4. buildEscrowClaimants creates dual time-bound predicates (Agent before, Client clawback after)', () => {
  const client = Keypair.random().publicKey();
  const agent = Keypair.random().publicKey();
  const deadline = 1800000000;
  const res = buildEscrowClaimants(client, agent, deadline);

  assert.equal(res.deadlineUnix, deadline);
  assert.equal(res.claimants.length, 2);
  assert.equal(res.claimants[0].destination, agent);
  assert.equal(res.claimants[1].destination, client);
  assert.equal(res.claimants[0].predicate.type, 'claimPredicateBeforeAbsoluteTime');
  assert.equal(res.claimants[0].predicate.absBefore, BigInt(deadline));
  assert.equal(res.claimants[1].predicate.type, 'claimPredicateNot');
});

test('5. buildEscrowClaimants rejects identical client/agent keys or invalid deadline', () => {
  const sameKey = Keypair.random().publicKey();
  assert.throws(() => buildEscrowClaimants(sameKey, sameKey, 1800000000), /must be distinct/);
  assert.throws(
    () => buildEscrowClaimants(sameKey, Keypair.random().publicKey(), -5),
    /Invalid deadline/,
  );
});

test('6. verifyDeliverable detects both exact match and payload tampering', async () => {
  const payload = JSON.stringify({ milestone: 'MS-01', status: 'done' });
  const expected = await sha256Hex(payload);

  const ok = await verifyDeliverable(payload, expected);
  assert.equal(ok.valid, true);
  assert.equal(ok.actualSha256, expected);

  const tampered = await verifyDeliverable(payload + ' ', expected);
  assert.equal(tampered.valid, false);
});

test('7. parseSorobanRpcResponse extracts result and surfaces JSON-RPC errors', () => {
  const ok = parseSorobanRpcResponse({ jsonrpc: '2.0', id: 1, result: { status: 'healthy' } }, 'getHealth');
  assert.equal(ok.status, 'healthy');

  assert.throws(
    () =>
      parseSorobanRpcResponse(
        { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Method not found' } },
        'badMethod',
      ),
    /Soroban RPC badMethod error -32601/,
  );
});

test('8. parseHorizonTransaction formats explorer URL and validates fields', () => {
  const parsed = parseHorizonTransaction({
    hash: 'a'.repeat(64),
    ledger: 123456,
    created_at: '2026-12-11T22:00:00Z',
    successful: true,
    source_account: Keypair.random().publicKey(),
    fee_charged: '300',
    operation_count: 3,
    memo_type: 'hash',
    memo: 'abc',
  });
  assert.equal(parsed.successful, true);
  assert.equal(parsed.ledger, 123456);
  assert.equal(parsed.explorerUrl, `https://stellar.expert/explorer/testnet/tx/${'a'.repeat(64)}`);
});

test('9. Constants match official Stellar Testnet Horizon, Soroban, Friendbot & Native XLM SAC', () => {
  assert.equal(HORIZON_TESTNET_URL, 'https://horizon-testnet.stellar.org');
  assert.equal(SOROBAN_TESTNET_URL, 'https://soroban-testnet.stellar.org');
  assert.equal(FRIENDBOT_URL, 'https://friendbot.stellar.org');
  assert.equal(NATIVE_XLM_SAC, 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC');
  assert.equal(TESTNET_PASSPHRASE, 'Test SDF Network ; September 2015');
});

test('10. Live Horizon Testnet verifies pre-captured testnet-proofs.json TX #1 & TX #2 are successful', async () => {
  const raw = await fs.readFile(path.join(ROOT_DIR, 'testnet-proofs.json'), 'utf8');
  const proof = JSON.parse(raw);

  assert.ok(proof.transactions.lockTx.hash);
  assert.ok(proof.transactions.settleTx.hash);
  assert.ok(proof.claimableBalanceId);

  const server = new Horizon.Server(HORIZON_TESTNET_URL);
  const [tx1, tx2] = await Promise.all([
    server.transactions().transaction(proof.transactions.lockTx.hash).call(),
    server.transactions().transaction(proof.transactions.settleTx.hash).call(),
  ]);

  assert.equal(tx1.successful, true);
  assert.equal(tx2.successful, true);
  assert.equal(tx1.hash, proof.transactions.lockTx.hash);
  assert.equal(tx2.hash, proof.transactions.settleTx.hash);
});

test('11. Live Soroban Testnet RPC returns healthy status and valid ledger sequence', async () => {
  const tel = await querySorobanTelemetry(SOROBAN_TESTNET_URL);
  assert.equal(tel.health.status, 'healthy');
  assert.ok(Number(tel.latestLedger.sequence) > 0);
  assert.equal(tel.nativeXlmSac, NATIVE_XLM_SAC);
});

test('12. Security invariant: zero Stellar secret keys (S[A-Z2-7]{55}) exist anywhere in repository files', async () => {
  const secretRegex = /\bS[A-Z2-7]{55}\b/;
  const filesToScan = [
    'README.md',
    'testnet-proofs.json',
    'package.json',
    'src/escrow-core.mjs',
    'scripts/run-testnet-proof.mjs',
    'docs/index.html',
    'docs/styles.css',
    'docs/app-src.js',
    'docs/testnet-proofs.json',
    'tests/escrow.test.mjs',
  ];
  for (const rel of filesToScan) {
    const full = path.join(ROOT_DIR, rel);
    const content = await fs.readFile(full, 'utf8');
    assert.equal(
      secretRegex.test(content),
      false,
      `Potential Stellar secret key detected in ${rel}`,
    );
  }
});
