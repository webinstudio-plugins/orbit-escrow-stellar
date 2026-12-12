import { Asset, BASE_FEE, Horizon, Keypair, Memo, Operation, TransactionBuilder } from '@stellar/stellar-sdk';
import {
  HORIZON_TESTNET_URL, SOROBAN_TESTNET_URL, TESTNET_PASSPHRASE,
  formatXlmAmount, sha256Hex, hexToBytes, fundWithFriendbot, buildEscrowClaimants,
  verifyDeliverable, querySorobanTelemetry, parseHorizonTransaction, STELLAR_EXPERT_ACCOUNT_BASE,
} from './escrow-core.mjs';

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
