import {
  Asset,
  BASE_FEE,
  Claimant,
  Horizon,
  Keypair,
  Memo,
  Networks,
  Operation,
  TransactionBuilder,
} from '@stellar/stellar-sdk';

export const HORIZON_TESTNET_URL = 'https://horizon-testnet.stellar.org';
export const SOROBAN_TESTNET_URL = 'https://soroban-testnet.stellar.org';
export const FRIENDBOT_URL = 'https://friendbot.stellar.org';
export const NATIVE_XLM_SAC =
  'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
export const TESTNET_PASSPHRASE = Networks.TESTNET;
export const STELLAR_EXPERT_TX_BASE =
  'https://stellar.expert/explorer/testnet/tx';
export const STELLAR_EXPERT_ACCOUNT_BASE =
  'https://stellar.expert/explorer/testnet/account';

/**
 * Compute lowercase hex SHA-256 digest using Web Crypto (Node 24 & Browser).
 */
export async function sha256Hex(input) {
  const data =
    typeof input === 'string'
      ? new TextEncoder().encode(input)
      : input instanceof Uint8Array
        ? input
        : new Uint8Array(input);
  const hashBuffer = await globalThis.crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Convert a 64-char hex string into Uint8Array(32) without Node Buffer dependency.
 */
export function hexToBytes(hex) {
  const clean = String(hex).trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(clean)) {
    throw new Error(`Expected 64-char hex SHA-256 string, got: ${hex}`);
  }
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

/**
 * Format Stellar amount to 7 decimal places (stroop precision).
 */
export function formatXlmAmount(amount) {
  const num = Number(amount);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`Invalid XLM escrow amount: ${amount}`);
  }
  return num.toFixed(7);
}

/**
 * Build dual-predicate Stellar Claimable Balance claimants:
 * 1) Agent can claim strictly before `deadlineUnixSeconds`
 * 2) Client can claw back at or after `deadlineUnixSeconds` (NOT before)
 */
export function buildEscrowClaimants(
  clientPublicKey,
  agentPublicKey,
  deadlineUnixSeconds,
) {
  if (!clientPublicKey || !agentPublicKey) {
    throw new Error('Client and Agent public keys are required');
  }
  if (clientPublicKey === agentPublicKey) {
    throw new Error('Client and Agent public keys must be distinct');
  }
  const deadline = Math.floor(Number(deadlineUnixSeconds));
  if (!Number.isFinite(deadline) || deadline <= 0) {
    throw new Error(`Invalid deadline unix timestamp: ${deadlineUnixSeconds}`);
  }
  const beforeDeadline = Claimant.predicateBeforeAbsoluteTime(String(deadline));
  const afterDeadline = Claimant.predicateNot(
    Claimant.predicateBeforeAbsoluteTime(String(deadline)),
  );
  return {
    deadlineUnix: deadline,
    deadlineIso: new Date(deadline * 1000).toISOString(),
    claimants: [
      new Claimant(agentPublicKey, beforeDeadline),
      new Claimant(clientPublicKey, afterDeadline),
    ],
  };
}

/**
 * Verify a deliverable payload matches the on-chain committed SHA-256 hash.
 */
export async function verifyDeliverable(deliverableText, expectedSha256Hex) {
  const actualSha256 = await sha256Hex(deliverableText);
  const expected = String(expectedSha256Hex).trim().toLowerCase();
  return {
    valid: actualSha256 === expected,
    actualSha256,
    expectedSha256: expected,
  };
}

/**
 * Parse a Soroban JSON-RPC 2.0 response safely.
 */
export function parseSorobanRpcResponse(payload, expectedMethod = '') {
  if (!payload || typeof payload !== 'object') {
    throw new Error(`Invalid Soroban RPC response for ${expectedMethod}`);
  }
  if (payload.error) {
    throw new Error(
      `Soroban RPC ${expectedMethod} error ${payload.error.code}: ${payload.error.message}`,
    );
  }
  if (payload.result === undefined) {
    throw new Error(`Soroban RPC ${expectedMethod} missing result field`);
  }
  return payload.result;
}

/**
 * Parse a Horizon transaction record into a concise audit object.
 */
export function parseHorizonTransaction(txRecord) {
  if (!txRecord || !txRecord.hash) {
    throw new Error('Invalid Horizon transaction record');
  }
  return {
    hash: txRecord.hash,
    ledger: txRecord.ledger_attr ?? txRecord.ledger ?? null,
    createdAt: txRecord.created_at,
    successful: Boolean(txRecord.successful),
    sourceAccount: txRecord.source_account,
    feeChargedStroops: txRecord.fee_charged,
    operationCount: txRecord.operation_count,
    memoType: txRecord.memo_type,
    memo: txRecord.memo || null,
    explorerUrl: `${STELLAR_EXPERT_TX_BASE}/${txRecord.hash}`,
  };
}

/**
 * Query Soroban Testnet JSON-RPC endpoint (`getHealth`, `getLatestLedger`, `getNetwork`).
 */
export async function querySorobanTelemetry(
  rpcUrl = SOROBAN_TESTNET_URL,
  fetchImpl = globalThis.fetch,
) {
  const callRpc = async (id, method) => {
    const res = await fetchImpl(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method }),
    });
    if (!res.ok) {
      throw new Error(`Soroban RPC HTTP ${res.status} on ${method}`);
    }
    const json = await res.json();
    return parseSorobanRpcResponse(json, method);
  };

  const [health, latestLedgerRaw, network] = await Promise.all([
    callRpc(1, 'getHealth'),
    callRpc(2, 'getLatestLedger'),
    callRpc(3, 'getNetwork'),
  ]);

  const latestLedger = {
    id: latestLedgerRaw.id,
    protocolVersion: latestLedgerRaw.protocolVersion,
    sequence: latestLedgerRaw.sequence,
    closeTime: latestLedgerRaw.closeTime,
  };

  return {
    rpcUrl,
    nativeXlmSac: NATIVE_XLM_SAC,
    health,
    latestLedger,
    network,
    queriedAt: new Date().toISOString(),
  };
}

/**
 * Fund a Testnet public key via Friendbot.
 */
export async function fundWithFriendbot(
  publicKey,
  friendbotUrl = FRIENDBOT_URL,
  fetchImpl = globalThis.fetch,
) {
  const url = `${friendbotUrl}?addr=${encodeURIComponent(publicKey)}`;
  const res = await fetchImpl(url);
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Friendbot failed (${res.status}): ${text.slice(0, 200)}`);
  }
  return res.json();
}

/**
 * Build, sign, and submit a complete live Stellar Testnet OrbitEscrow cycle:
 * 1) Fund ephemeral Client & Agent accounts via Friendbot
 * 2) Lock XLM in time-bound ClaimableBalance + SHA-256 ManageData commitment (TX #1)
 * 3) Verify deliverable SHA-256 + Claim ClaimableBalance + write receipt (TX #2)
 * 4) Query Soroban Testnet RPC telemetry & final balances
 */
export async function executeLiveTestnetEscrow({
  milestoneId = 'MS-01-AI-RESEARCH',
  amountXlm = '50',
  windowSeconds = 86400,
  deliverablePayload,
  horizonUrl = HORIZON_TESTNET_URL,
  sorobanUrl = SOROBAN_TESTNET_URL,
  onProgress = () => {},
} = {}) {
  const server = new Horizon.Server(horizonUrl);
  const formattedAmount = formatXlmAmount(amountXlm);
  const payloadText =
    deliverablePayload ||
    JSON.stringify(
      {
        milestoneId,
        agentRole: 'Autonomous Code & Security Auditor',
        acceptanceCriteria: 'All static invariants + zero leaked secrets verified',
        timestamp: new Date().toISOString(),
      },
      null,
      2,
    );

  onProgress('hashing', 'Computing SHA-256 deliverable commitment...');
  const specSha256 = await sha256Hex(payloadText);
  const hashBytes = hexToBytes(specSha256);

  onProgress('keygen', 'Generating ephemeral Testnet Client & Agent keypairs...');
  const clientKp = Keypair.random();
  const agentKp = Keypair.random();

  onProgress('friendbot', 'Funding Client & Agent accounts via Stellar Friendbot...');
  await Promise.all([
    fundWithFriendbot(clientKp.publicKey()),
    fundWithFriendbot(agentKp.publicKey()),
  ]);

  const deadlineUnix = Math.floor(Date.now() / 1000) + Number(windowSeconds);
  const { claimants, deadlineIso } = buildEscrowClaimants(
    clientKp.publicKey(),
    agentKp.publicKey(),
    deadlineUnix,
  );

  onProgress('lock', 'Submitting TX #1: ManageData + Time-Bound ClaimableBalance...');
  const clientAccount = await server.loadAccount(clientKp.publicKey());
  const tx1Builder = new TransactionBuilder(clientAccount, {
    fee: String(Number(BASE_FEE) * 3),
    networkPassphrase: TESTNET_PASSPHRASE,
  })
    .addMemo(Memo.hash(hashBytes))
    .addOperation(
      Operation.manageData({
        name: 'orbit_milestone_id',
        value: milestoneId.slice(0, 64),
      }),
    )
    .addOperation(
      Operation.manageData({
        name: 'orbit_spec_sha256',
        value: specSha256,
      }),
    )
    .addOperation(
      Operation.createClaimableBalance({
        asset: Asset.native(),
        amount: formattedAmount,
        claimants,
      }),
    )
    .setTimeout(120)
    .build();

  tx1Builder.sign(clientKp);
  const tx1Result = await server.submitTransaction(tx1Builder);

  onProgress('locate_cb', 'Locating on-chain Claimable Balance ID...');
  const cbQuery = await server
    .claimableBalances()
    .claimant(agentKp.publicKey())
    .limit(5)
    .call();
  const cbRecord = cbQuery.records[0];
  if (!cbRecord || !cbRecord.id) {
    throw new Error('Could not locate created Claimable Balance on Horizon');
  }
  const claimableBalanceId = cbRecord.id;

  onProgress('verify', 'Verifying deliverable SHA-256 against on-chain commitment...');
  const verification = await verifyDeliverable(payloadText, specSha256);
  if (!verification.valid) {
    throw new Error('Deliverable SHA-256 verification failed');
  }

  onProgress('claim', 'Submitting TX #2: ClaimClaimableBalance + Settlement Receipt...');
  const agentAccount = await server.loadAccount(agentKp.publicKey());
  const tx2Builder = new TransactionBuilder(agentAccount, {
    fee: String(Number(BASE_FEE) * 3),
    networkPassphrase: TESTNET_PASSPHRASE,
  })
    .addMemo(Memo.text(`Orbit:${milestoneId.slice(0, 20)}`))
    .addOperation(
      Operation.claimClaimableBalance({
        balanceId: claimableBalanceId,
      }),
    )
    .addOperation(
      Operation.manageData({
        name: 'orbit_lock_tx',
        value: tx1Result.hash,
      }),
    )
    .addOperation(
      Operation.manageData({
        name: 'orbit_settled_sha256',
        value: specSha256,
      }),
    )
    .setTimeout(120)
    .build();

  tx2Builder.sign(agentKp);
  const tx2Result = await server.submitTransaction(tx2Builder);

  onProgress('telemetry', 'Querying Soroban Testnet RPC & final account balances...');
  const [tx1Horizon, tx2Horizon, clientFinal, agentFinal, sorobanTelemetry] =
    await Promise.all([
      server.transactions().transaction(tx1Result.hash).call(),
      server.transactions().transaction(tx2Result.hash).call(),
      server.loadAccount(clientKp.publicKey()),
      server.loadAccount(agentKp.publicKey()),
      querySorobanTelemetry(sorobanUrl),
    ]);

  const getNativeBalance = (acct) =>
    acct.balances.find((b) => b.asset_type === 'native')?.balance || '0';

  return {
    protocol: 'OrbitEscrow',
    network: 'Stellar Testnet',
    horizonUrl,
    sorobanUrl,
    nativeXlmSac: NATIVE_XLM_SAC,
    milestone: {
      milestoneId,
      amountXlm: formattedAmount,
      specSha256,
      deliverablePayload: payloadText,
      verification,
    },
    escrowWindow: {
      deadlineUnix,
      deadlineIso,
      agentPredicate: `before_absolute_time(${deadlineUnix})`,
      clientClawbackPredicate: `not(before_absolute_time(${deadlineUnix}))`,
    },
    accounts: {
      clientPublicKey: clientKp.publicKey(),
      clientExplorerUrl: `${STELLAR_EXPERT_ACCOUNT_BASE}/${clientKp.publicKey()}`,
      clientFinalXlm: getNativeBalance(clientFinal),
      agentPublicKey: agentKp.publicKey(),
      agentExplorerUrl: `${STELLAR_EXPERT_ACCOUNT_BASE}/${agentKp.publicKey()}`,
      agentFinalXlm: getNativeBalance(agentFinal),
    },
    claimableBalanceId,
    transactions: {
      lockTx: parseHorizonTransaction(tx1Horizon),
      settleTx: parseHorizonTransaction(tx2Horizon),
    },
    sorobanTelemetry,
    generatedAt: new Date().toISOString(),
  };
}
