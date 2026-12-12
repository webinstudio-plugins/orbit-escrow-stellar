import {
  Account, Address, Asset, Contract, Keypair, Networks, StrKey, TransactionBuilder,
  nativeToScVal, scValToNative, xdr,
} from '@stellar/stellar-base';
import * as rpc from '@stellar/stellar-sdk/rpc';
import {
  HORIZON_TESTNET_URL, SOROBAN_TESTNET_URL, NATIVE_XLM_SAC, STELLAR_EXPERT_TX_BASE,
  hexToBytes, fundWithFriendbot, parseHorizonTransaction, sha256Hex, stroopsToXlm, xlmToStroops,
} from './escrow-core.mjs';

export const network = new rpc.Server(SOROBAN_TESTNET_URL, { timeout: 18000 });
// SDK 14's RPC constructor does not forward its timeout to the Axios instance.
if (network.httpClient?.defaults) network.httpClient.defaults.timeout = 18000;
export const EXPERT = 'https://stellar.expert/explorer/testnet';
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const encoder = new TextEncoder();
const COST_PER_OPERATION = '1000';
const ERRORS = [
  '', 'InvalidAmount', 'InvalidDeadline', 'SelfEscrow', 'NotFound', 'AlreadySettled',
  'DeadlineExpired', 'DeadlineNotReached', 'HashMismatch', 'UnsupportedToken', 'Overflow', 'InvalidParty',
];

export function check(condition, message) {
  if (!condition) throw new Error(message);
}

export function safeMessage(error) {
  return String(error?.message ?? 'Testnet request failed').split('\n')[0]
    .replace(/S[A-Z2-7]{55}/g, '[redacted]').slice(0, 260);
}

export async function retryRead(read, attempts = 4, delay = 900) {
  for (let i = 1; ; i++) {
    try {
      return await read();
    } catch (error) {
      if (i >= attempts || error instanceof ContractError) throw error;
      await sleep(delay * i);
    }
  }
}

export async function requireTestnet() {
  const info = await retryRead(() => network.getNetwork());
  check(info.passphrase === Networks.TESTNET, 'RPC network mismatch. Signing disabled.');
  check(Asset.native().contractId(info.passphrase) === NATIVE_XLM_SAC, 'Unexpected native asset contract.');
  return info;
}

// No private key is returned, serialized, logged or written to browser storage.
export async function makeFundedSigner() {
  const key = Keypair.random();
  const address = key.publicKey();
  try {
    await fundWithFriendbot(address);
  } catch (error) {
    // A timeout can happen after Friendbot has funded the account.
    try {
      await retryRead(() => network.getAccount(address), 3);
    } catch {
      throw error;
    }
  }
  await retryRead(() => network.getAccount(address), 5);
  return {
    address,
    async sign(tx) {
      check(tx.networkPassphrase === Networks.TESTNET, 'Refusing a non-Testnet transaction.');
      tx.sign(key);
      return tx;
    },
  };
}

export const addressVal = address => new Address(address).toScVal();
export const bytesVal = value => nativeToScVal(typeof value === 'string' ? encoder.encode(value) : value);
export function idVal(value) {
  const text = String(value);
  check(/^[1-9]\d{0,19}$/.test(text) && BigInt(text) <= 0xffffffffffffffffn, 'Enter a positive u64 escrow ID.');
  return nativeToScVal(BigInt(text), { type: 'u64' });
}

// RPC values are normalized once. All u64/i128 fields stay decimal strings.
export function normalize(value) {
  if (typeof value === 'bigint') return value.toString();
  if (value instanceof Uint8Array) return Array.from(value, b => b.toString(16).padStart(2, '0')).join('');
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, normalize(item)]));
  }
  return value;
}

export function fromVal(value) {
  return normalize(scValToNative(value));
}

export function decodeEvent(event) {
  const body = event.body().v0();
  return {
    contractId: event.contractId() ? StrKey.encodeContract(event.contractId()) : null,
    topics: body.topics().map(fromVal),
    data: fromVal(body.data()),
    xdr: event.toXDR('base64'),
  };
}

export class ContractError extends Error {
  constructor(message, ledger) {
    const code = Number(/Error\(Contract,\s*#(\d+)\)/.exec(message)?.[1]);
    const name = ERRORS[code];
    super(name ? `OrbitError::${name} (#${code})` : `Soroban simulation failed. ${message.split('\n')[0]}`);
    this.code = code;
    this.errorName = name;
    this.ledger = ledger;
    this.diagnostic = message.split('\n')[0].slice(0, 180);
  }
}

function unsigned(account, op) {
  return new TransactionBuilder(account, {
    networkPassphrase: Networks.TESTNET,
    fee: COST_PER_OPERATION,
  }).addOperation(op).setTimeout(180).build();
}

async function simulate(tx) {
  const result = await retryRead(() => network.simulateTransaction(tx));
  if (rpc.Api.isSimulationError(result)) throw new ContractError(result.error, result.latestLedger);
  check(result.result, 'No simulation value returned.');
  return result;
}

export async function view(contractId, source, method, ...args) {
  // Read simulations need an envelope but consume neither fees nor a sequence number.
  const op = new Contract(contractId).call(method, ...args);
  const simulation = await simulate(unsigned(new Account(source, '0'), op));
  return { ledger: simulation.latestLedger, value: fromVal(simulation.result.retval) };
}

export async function readStats(contractId, source) {
  return view(contractId, source, 'get_stats');
}

export async function readEscrow(contractId, source, id) {
  const { ledger, value } = await view(contractId, source, 'get_escrow', idVal(id));
  const status = value.status?.[0];
  check(value.id === String(id) && ['Open', 'Released', 'Reclaimed'].includes(status), 'Malformed escrow record.');
  return { ledger, value: { ...value, status } };
}

export async function previewHash(contractId, source, payload) {
  return view(contractId, source, 'verify_hash_preview', bytesVal(payload));
}

export async function readBalance(account, source) {
  const response = await view(NATIVE_XLM_SAC, source, 'balance', addressVal(account));
  return { ledger: response.ledger, stroops: response.value, xlm: stroopsToXlm(response.value) };
}

// Use RPC close time on both sides of the boundary. Wall time only limits
// how long the UI waits for a ledger and never authorizes a refund.
export async function afterDeadline(deadline, onLedger = () => {}) {
  const cutoff = Date.now() + 90000;
  while (Date.now() < cutoff) {
    const { sequence, closeTime } = await retryRead(() => network.getLatestLedger());
    if (Number(closeTime) > deadline) return { sequence, closeTime };
    onLedger(sequence, deadline - Number(closeTime));
    await sleep(1800);
  }
  throw new Error('No ledger closed after the refund deadline.');
}

export async function verifyDeployment(contractId, source, wasmHash) {
  const [token, code] = await Promise.all([
    view(contractId, source, 'get_token'),
    retryRead(() => network.getContractWasmByContractId(contractId)),
  ]);
  check(token.value === NATIVE_XLM_SAC, 'The deployed token is not native Testnet XLM.');
  const digest = await sha256Hex(code);
  check(digest === wasmHash, 'Deployed WASM checksum mismatch.');
  return { contractId, nativeXlmSac: token.value, wasmHash: digest, wasmBytes: code.length, ledger: token.ledger };
}

export async function horizonTx(hash) {
  check(/^[0-9a-f]{64}$/.test(hash), 'Invalid transaction hash.');
  return retryRead(async () => {
    const res = await fetch(`${HORIZON_TESTNET_URL}/transactions/${hash}`, { signal: AbortSignal.timeout(15000) });
    check(res.ok, `Horizon could not confirm this transaction (HTTP ${res.status}).`);
    const record = await res.json();
    check(record.hash === hash && record.successful === true, 'Horizon transaction mismatch.');
    return parseHorizonTransaction(record);
  }, 5);
}

async function waitForTransaction(tracker) {
  const { hash, maxTime, firstLedger } = tracker.pending;
  const cutoff = Date.now() + 95000;
  while (Date.now() < cutoff) {
    const result = await retryRead(() => network.getTransaction(hash));
    check(result.txHash === hash, 'RPC returned a different transaction hash.');
    if (result.status === 'FAILED') {
      delete tracker.pending;
      throw new Error(`Testnet transaction failed. ${hash}`);
    }
    if (result.status === 'SUCCESS') return result;
    check(result.status === 'NOT_FOUND', 'Unexpected RPC transaction status.');
    // A missing hash is final only when RPC covers the entire possible
    // inclusion window and the signed transaction has expired on the ledger.
    if (maxTime > 0 && Number(result.latestLedgerCloseTime) > maxTime && result.oldestLedger <= firstLedger) {
      delete tracker.pending;
      throw new Error(`Transaction expired without inclusion. ${hash}`);
    }
    await sleep(1350);
  }
  throw new Error(`Confirmation timed out. Check this hash before retrying. ${hash}`);
}

async function broadcast(signer, op, feePayer, tracker, operationHash) {
  const account = await retryRead(() => network.getAccount(signer.address));
  const draft = unsigned(account, op);
  const simulation = await simulate(draft);
  const prepared = rpc.assembleTransaction(draft, simulation).build();
  const signed = await signer.sign(prepared);
  check(normalize(signed.hash()) === normalize(prepared.hash()), 'Transaction changed while signing.');
  let envelope = signed;
  if (feePayer) {
    const bump = TransactionBuilder.buildFeeBumpTransaction(
      feePayer.address, COST_PER_OPERATION, signed, Networks.TESTNET,
    );
    envelope = await feePayer.sign(bump);
  }
  const hash = normalize(envelope.hash());
  tracker.pending = {
    hash, operationHash, sourceAccount: signer.address, feeAccount: feePayer?.address ?? signer.address,
    maxTime: Number(signed.timeBounds.maxTime), firstLedger: simulation.latestLedger,
  };
  let sent;
  let lostReply = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      sent = await network.sendTransaction(envelope);
    } catch {
      // A later rejection (e.g. bad sequence) cannot rule out the first
      // submission having succeeded while the connection was down.
      lostReply = true;
      if (attempt === 2) break;
    }
    if (sent && sent.status !== 'TRY_AGAIN_LATER') break;
    await sleep(1200 * (attempt + 1));
  }
  if (sent?.status === 'ERROR' && !lostReply) {
    const code = sent.errorResult?.result().switch().name;
    delete tracker.pending;
    throw new Error(`Testnet rejected the transaction (${code ?? 'unknown'}). ${hash}`);
  }
  if (sent) check(sent.hash === hash, 'RPC returned a different transaction hash.');
}

// Keep only the public transaction identifiers in memory. On a lost response
// the same run can check the original hash without signing a second lock.
export async function submit(signer, op, feePayer, tracker = {}) {
  const operationHash = await sha256Hex(op.toXDR());
  if (!tracker.pending) await broadcast(signer, op, feePayer, tracker, operationHash);
  const { hash, sourceAccount, feeAccount } = tracker.pending;
  check(tracker.pending.operationHash === operationHash && sourceAccount === signer.address &&
    feeAccount === (feePayer?.address ?? signer.address), 'A different transaction is awaiting confirmation.');
  const result = await waitForTransaction(tracker);
  check(result.returnValue, 'Missing confirmed transaction return value.');
  const tx = {
    hash, ledger: result.ledger, createdAt: new Date(result.createdAt * 1000).toISOString(),
    sourceAccount, feeAccount,
    feeChargedStroops: result.resultXdr.feeCharged().toString(), feeBump: result.feeBump,
    successful: true, explorerUrl: `${STELLAR_EXPERT_TX_BASE}/${hash}`,
    returnValue: fromVal(result.returnValue),
    events: result.events.contractEventsXdr.flat().map(decodeEvent),
  };
  delete tracker.pending;
  return tx;
}

export function requireEvent(tx, contractId, kind) {
  const event = tx.events.find(event => event.contractId === contractId &&
    event.topics.length === 2 && event.topics[0] === 'orbit' && event.topics[1] === kind);
  check(event, `Missing confirmed orbit/${kind} contract event.`);
  return event;
}

export function createOperation(contractId, { client, agent, amountXlm, sha256, deadline, title }) {
  const amount = xlmToStroops(amountXlm);
  check(amount > 0n, 'Enter a positive XLM amount.');
  check(client !== agent, 'Client and agent must be distinct.');
  return new Contract(contractId).call(
    'create_escrow', addressVal(client), addressVal(agent), addressVal(NATIVE_XLM_SAC),
    nativeToScVal(amount, { type: 'i128' }), bytesVal(hexToBytes(sha256)),
    nativeToScVal(BigInt(deadline), { type: 'u64' }), xdr.ScVal.scvString(title),
  );
}

export async function createEscrow(contractId, client, agent, details, feePayer, tracker) {
  const op = createOperation(contractId, { ...details, client: client.address, agent: agent.address });
  const tx = await submit(client, op, feePayer, tracker);
  const event = requireEvent(tx, contractId, 'created');
  check(event.data[0] === tx.returnValue && event.data[1] === client.address &&
    event.data[2] === agent.address && event.data[3] === String(xlmToStroops(details.amountXlm)) &&
    event.data[4] === details.sha256 && event.data[5] === String(details.deadline), 'Lock event mismatch.');
  return tx;
}

export async function tamperTest(contractId, agentAddress, id, payload) {
  const changed = payload + ' ';
  const before = await readEscrow(contractId, agentAddress, id);
  check(before.value.status === 'Open' && before.value.agent === agentAddress, 'Escrow is not open for this agent.');
  let rejected;
  try {
    await view(contractId, agentAddress, 'verify_and_release', idVal(id), bytesVal(changed));
  } catch (error) {
    if (!(error instanceof ContractError) || error.errorName !== 'HashMismatch') throw error;
    rejected = error;
  }
  check(rejected, 'Tampered payload was accepted. Settlement halted.');
  const after = await readEscrow(contractId, agentAddress, id);
  check(JSON.stringify(before.value) === JSON.stringify(after.value), 'Escrow changed during the negative control.');
  return {
    method: 'simulateTransaction', submitted: false, ledger: rejected.ledger,
    error: 'OrbitError::HashMismatch', code: rejected.code, diagnostic: rejected.diagnostic,
    mutation: 'Appended one ASCII space', tamperedSha256: await sha256Hex(changed),
    before, after,
  };
}

export async function releaseEscrow(contractId, agent, id, payload, feePayer, tracker) {
  const op = new Contract(contractId).call('verify_and_release', idVal(id), bytesVal(payload));
  const tx = await submit(agent, op, feePayer, tracker);
  const event = requireEvent(tx, contractId, 'released');
  check(tx.returnValue === await sha256Hex(payload) && event.data[0] === String(id) &&
    event.data[1] === agent.address && event.data[3] === tx.returnValue, 'Release event or digest mismatch.');
  return tx;
}

export async function reclaimEscrow(contractId, client, id, feePayer, tracker) {
  const tx = await submit(client, new Contract(contractId).call('reclaim_expired', idVal(id)), feePayer, tracker);
  const event = requireEvent(tx, contractId, 'reclaimed');
  check(event.data[0] === String(id) && event.data[1] === client.address &&
    event.data[2] === tx.returnValue, 'Reclaim event mismatch.');
  return tx;
}
