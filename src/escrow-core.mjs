import { Claimant, Networks } from '@stellar/stellar-base';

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
    throw new Error('Expected 64-char hex SHA-256 string');
  }
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    bytes[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return bytes;
}

// Keep XLM exact across form input, i128 arguments and Horizon balances.
export const STROOPS = 10_000_000n;

export function xlmToStroops(amount) {
  const text = String(amount).trim();
  if (!/^\d{1,12}(\.\d{1,7})?$/.test(text)) throw new Error('Invalid XLM escrow amount');
  const [whole, fraction = ''] = text.split('.');
  const value = BigInt(whole) * STROOPS + BigInt(fraction.padEnd(7, '0'));
  if (value > 9223372036854775807n) throw new Error('Invalid XLM escrow amount');
  return value;
}

export function stroopsToXlm(amount) {
  const value = BigInt(amount);
  const abs = value < 0n ? -value : value;
  return `${value < 0n ? '-' : ''}${abs / STROOPS}.${String(abs % STROOPS).padStart(7, '0')}`;
}

export function formatXlmAmount(amount) {
  const value = xlmToStroops(amount);
  if (value === 0n) throw new Error('Invalid XLM escrow amount');
  return stroopsToXlm(value);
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
      signal: AbortSignal.timeout(15000),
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
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(35000) });
  if (!res.ok) {
    throw new Error(`Friendbot could not fund a Testnet wallet (HTTP ${res.status}).`);
  }
  return res.json();
}
