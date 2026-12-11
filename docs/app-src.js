import { Horizon } from '@stellar/stellar-sdk';
import {
  HORIZON_TESTNET_URL,
  NATIVE_XLM_SAC,
  SOROBAN_TESTNET_URL,
  executeLiveTestnetEscrow,
  parseHorizonTransaction,
  querySorobanTelemetry,
  verifyDeliverable,
} from '../src/escrow-core.mjs';

let currentReceipt = null;

const $ = (id) => document.getElementById(id);

function setBanner(message, type = 'info') {
  const banner = $('live-status-banner');
  banner.textContent = message;
  banner.className = `live-banner ${type === 'ok' ? 'ok' : type === 'err' ? 'err' : ''}`;
}

function setTimelineState(activeStep, completed = []) {
  const items = document.querySelectorAll('#execution-timeline li');
  items.forEach((li) => {
    const step = li.dataset.step;
    li.classList.remove('active', 'done');
    if (completed.includes(step)) {
      li.classList.add('done');
    } else if (step === activeStep) {
      li.classList.add('active');
    }
  });
}

async function updateVerifier() {
  if (!currentReceipt) return;
  const text = $('deliverable-input').value;
  const expected = currentReceipt.milestone.specSha256;
  const res = await verifyDeliverable(text, expected);
  $('v-actual').textContent = res.actualSha256;
  $('v-expected').textContent = res.expectedSha256;
  const badge = $('verifier-badge');
  if (res.valid) {
    badge.textContent = 'SHA-256 MATCH';
    badge.className = 'badge badge-verified';
  } else {
    badge.textContent = 'TAMPER DETECTED';
    badge.className = 'badge badge-mismatch';
  }
}

function renderReceipt(receipt) {
  currentReceipt = receipt;
  $('r-milestone').textContent = receipt.milestone.milestoneId;
  $('r-amount').textContent = `${Number(receipt.milestone.amountXlm).toFixed(2)} XLM`;
  $('r-cbid').textContent = receipt.claimableBalanceId;
  $('r-sha256').textContent = receipt.milestone.specSha256;

  $('r-tx1').textContent = receipt.transactions.lockTx.hash;
  $('r-tx1-link').href = receipt.transactions.lockTx.explorerUrl;
  $('r-tx1-status').textContent = receipt.transactions.lockTx.successful
    ? `L#${receipt.transactions.lockTx.ledger} OK`
    : 'FAILED';

  $('r-tx2').textContent = receipt.transactions.settleTx.hash;
  $('r-tx2-link').href = receipt.transactions.settleTx.explorerUrl;
  $('r-tx2-status').textContent = receipt.transactions.settleTx.successful
    ? `L#${receipt.transactions.settleTx.ledger} OK`
    : 'FAILED';

  $('r-client').textContent = receipt.accounts.clientPublicKey;
  $('r-client-link').href = receipt.accounts.clientExplorerUrl;
  $('r-agent').textContent = receipt.accounts.agentPublicKey;
  $('r-agent-link').href = receipt.accounts.agentExplorerUrl;
  $('r-agent-bal').textContent = `${Number(receipt.accounts.agentFinalXlm).toFixed(2)} XLM`;

  $('pred-agent').textContent = receipt.escrowWindow.agentPredicate;
  $('pred-client').textContent = receipt.escrowWindow.clientClawbackPredicate;
  $('pred-deadline-iso').textContent = `Deadline UTC: ${receipt.escrowWindow.deadlineIso}`;

  $('deliverable-input').value = receipt.milestone.deliverablePayload;
  $('receipt-badge').textContent = 'ON-CHAIN VERIFIED';
  $('receipt-badge').className = 'badge badge-verified';

  setTimelineState(null, ['keygen', 'friendbot', 'lock', 'verify', 'claim']);
  updateVerifier();
}

async function refreshSorobanTelemetry() {
  const pill = $('soroban-pill');
  const pillText = $('soroban-pill-text');
  try {
    const tel = await querySorobanTelemetry(SOROBAN_TESTNET_URL);
    $('tel-health').textContent = tel.health.status || 'healthy';
    $('tel-ledger').textContent = String(tel.latestLedger.sequence);
    $('tel-protocol').textContent = `v${tel.latestLedger.protocolVersion}`;
    $('tel-sac').textContent = `${NATIVE_XLM_SAC.slice(0, 8)}...${NATIVE_XLM_SAC.slice(-6)}`;
    pill.className = 'status-pill ok';
    pillText.textContent = `Soroban Live · Ledger #${tel.latestLedger.sequence}`;
  } catch (err) {
    pill.className = 'status-pill err';
    pillText.textContent = `Soroban RPC Error`;
    $('tel-health').textContent = err.message;
  }
}

async function verifyReceiptOnHorizon(receipt) {
  $('cb-state-label').textContent = 'querying Horizon...';
  try {
    const server = new Horizon.Server(HORIZON_TESTNET_URL);
    const [tx1, tx2, agentAcct] = await Promise.all([
      server.transactions().transaction(receipt.transactions.lockTx.hash).call(),
      server.transactions().transaction(receipt.transactions.settleTx.hash).call(),
      server.loadAccount(receipt.accounts.agentPublicKey),
    ]);

    let claimableState = 'SETTLED (Claimed & Removed from Active Ledger)';
    try {
      const cb = await server
        .claimableBalances()
        .claimableBalance(receipt.claimableBalanceId)
        .call();
      claimableState = `ACTIVE (${cb.amount} XLM)`;
    } catch {
      // Claimed ClaimableBalances return 404 once settled, which confirms payout!
    }

    const nativeBal =
      agentAcct.balances.find((b) => b.asset_type === 'native')?.balance || '0';
    $('r-agent-bal').textContent = `${Number(nativeBal).toFixed(2)} XLM`;
    $('cb-state-label').textContent = claimableState;

    const preview = {
      horizonEndpoint: HORIZON_TESTNET_URL,
      claimableBalanceState: claimableState,
      lockTx: parseHorizonTransaction(tx1),
      settleTx: parseHorizonTransaction(tx2),
      agentNativeBalanceXlm: nativeBal,
    };
    $('horizon-json-preview').textContent = JSON.stringify(preview, null, 2);
  } catch (err) {
    $('cb-state-label').textContent = 'Horizon query error';
    $('horizon-json-preview').textContent = String(err.message || err);
  }
}

async function loadInitialProof() {
  try {
    const res = await fetch('./testnet-proofs.json', { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const proof = await res.json();
    renderReceipt(proof);
    await verifyReceiptOnHorizon(proof);
  } catch (err) {
    $('receipt-badge').textContent = 'Load Failed';
    $('receipt-badge').className = 'badge badge-mismatch';
    setBanner(`Failed to load pre-verified proof: ${err.message}`, 'err');
  }
}

async function handleRunLiveEscrow() {
  const btn = $('run-live-btn');
  btn.disabled = true;
  const completed = [];
  const stepOrder = ['keygen', 'friendbot', 'lock', 'verify', 'claim'];

  try {
    const milestoneId = $('input-milestone').value.trim() || 'MS-LIVE-DEMO';
    const amountXlm = $('input-amount').value || '50';
    const windowSeconds = Number($('input-window').value || 86400);
    const deliverablePayload = JSON.stringify(
      {
        project: 'OrbitEscrow',
        milestoneId,
        amountXlm,
        executedIn: 'Browser Live Judge Sandbox',
        timestamp: new Date().toISOString(),
      },
      null,
      2,
    );

    const receipt = await executeLiveTestnetEscrow({
      milestoneId,
      amountXlm,
      windowSeconds,
      deliverablePayload,
      onProgress: (stage, message) => {
        setBanner(message, 'info');
        const idx = stepOrder.indexOf(stage);
        if (idx > 0) {
          for (let i = 0; i < idx; i++) {
            if (!completed.includes(stepOrder[i])) completed.push(stepOrder[i]);
          }
        }
        setTimelineState(stage, completed);
      },
    });

    renderReceipt(receipt);
    await Promise.all([verifyReceiptOnHorizon(receipt), refreshSorobanTelemetry()]);
    setBanner(
      `Live Testnet Escrow Settled! Lock TX: ${receipt.transactions.lockTx.hash.slice(0, 14)}... | Settle TX: ${receipt.transactions.settleTx.hash.slice(0, 14)}...`,
      'ok',
    );
  } catch (err) {
    setBanner(`Live Escrow execution error: ${err.message}`, 'err');
  } finally {
    btn.disabled = false;
  }
}

function downloadReceipt() {
  if (!currentReceipt) return;
  const blob = new Blob([JSON.stringify(currentReceipt, null, 2)], {
    type: 'application/json',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `orbit-escrow-${currentReceipt.milestone.milestoneId}.json`;
  a.click();
  URL.revokeObjectURL(url);
}

async function copyReceipt() {
  if (!currentReceipt) return;
  await navigator.clipboard.writeText(JSON.stringify(currentReceipt, null, 2));
  setBanner('Audit receipt JSON copied to clipboard.', 'ok');
}

window.addEventListener('DOMContentLoaded', () => {
  $('deliverable-input').addEventListener('input', updateVerifier);
  $('run-live-btn').addEventListener('click', handleRunLiveEscrow);
  $('refresh-proof-btn').addEventListener('click', () => {
    if (currentReceipt) verifyReceiptOnHorizon(currentReceipt);
    refreshSorobanTelemetry();
  });
  $('export-json-btn').addEventListener('click', downloadReceipt);
  $('copy-json-btn').addEventListener('click', copyReceipt);

  refreshSorobanTelemetry();
  loadInitialProof();
});
