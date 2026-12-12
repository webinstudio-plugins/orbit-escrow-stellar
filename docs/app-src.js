import freighter from '@stellar/freighter-api';
import proof from './testnet-proofs.json';
import { TESTNET_PASSPHRASE, sha256Hex, stroopsToXlm } from '../src/escrow-core.mjs';
import {
  EXPERT, check, horizonTx, network, previewHash, readEscrow, readStats, reclaimEscrow,
  requireTestnet, retryRead, safeMessage, verifyDeployment,
} from '../src/soroban.mjs';
import { connectFreighter } from '../src/freighter.mjs';
import { createRun, validatePublicText } from '../src/run-session.mjs';

const $ = id => document.getElementById(id);
const { contractId, accounts, transactions } = proof;
const source = accounts.deployer;
const short = (value, n = 8) => value.slice(0, n) + '…' + value.slice(-n);
const integer = value => BigInt(value).toLocaleString('en-US');
const xlm = stroops => {
  const [whole, decimals] = stroopsToXlm(stroops).split('.');
  const fraction = decimals.replace(/0+$/, '');
  return integer(whole) + (fraction ? '.' + fraction : '');
};
const utc = value => {
  const time = new Date(Number(value) * 1000);
  if (Number.isNaN(time.valueOf())) return `${value} Unix seconds`;
  return time.toLocaleString('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit',
    second: '2-digit', timeZone: 'UTC', hourCycle: 'h23',
  }) + ' UTC';
};
let wallet = null;
let connecting = false;
let running = false;
let session = null;
let inspected = null;
let latestTime = 0;
const sessionRecords = new Map();

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}

function external(url, text, title) {
  const a = element('a');
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.href = url;
  a.title = title ?? text;
  a.append(element('code', text), icon('up'));
  return a;
}

function show(id, text, state = '') {
  const node = $(id);
  node.textContent = text;
  node.dataset.state = state;
  node.hidden = !text;
}

let toastTimeout;
function toast(message) {
  clearTimeout(toastTimeout);
  show('toast', message);
  toastTimeout = setTimeout(() => show('toast', ''), 4800);
}

async function copy(value, label) {
  try {
    await navigator.clipboard.writeText(value);
    toast(label + ' copied.');
  } catch {
    toast('Clipboard unavailable. Select the value to copy it.');
  }
}

function download(data, name) {
  const text = JSON.stringify(data, null, 2);
  if (/S[A-Z2-7]{55}/.test(text)) return toast('This export contains sensitive data. Download blocked.');
  const link = element('a');
  link.href = URL.createObjectURL(new Blob([text + '\n'], { type: 'application/json' }));
  link.download = 'orbit-' + name + '.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 3000);
}

function setupContract() {
  $('contract-link').href = `${EXPERT}/contract/${contractId}`;
  $('contract-link').title = contractId;
  $('asset-link').href = `${EXPERT}/contract/${proof.nativeXlmSac}`;
  const mobile = window.matchMedia('(max-width: 960px)');
  function renderAddress() {
    $('contract-id').textContent = mobile.matches ? short(contractId, 8) : contractId;
    $('contract-link').setAttribute('aria-label', $('contract-id').textContent + ' · View contract on Stellar Expert');
  }
  mobile.addEventListener('change', renderAddress);
  renderAddress();
  $('copy-contract').addEventListener('click', () => copy(contractId, 'Contract ID'));
  const links = [...document.querySelectorAll('nav a')];
  function updateNav() {
    const atEnd = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 10;
    let current = atEnd ? links.at(-1) : links[0];
    if (!atEnd) {
      for (const a of links) if (document.querySelector(a.hash).getBoundingClientRect().top <= 120) current = a;
    }
    for (const a of links) {
      if (a === current) a.setAttribute('aria-current', 'location');
      else a.removeAttribute('aria-current');
    }
  }
  window.addEventListener('scroll', updateNav, { passive: true });
  updateNav();
}

let refreshing = false;
async function refresh() {
  if (refreshing) return;
  refreshing = $('refresh').disabled = true;
  try {
    const [latest, stats, info] = await Promise.all([
      retryRead(() => network.getLatestLedger(), 2), readStats(contractId, source),
      retryRead(() => network.getNetwork(), 2),
    ]);
    check(info.passphrase === TESTNET_PASSPHRASE, 'Check the Testnet connection.');
    latestTime = Number(latest.closeTime);
    $('ledger').textContent = 'Ledger ' + integer(latest.sequence);
    $('protocol').textContent = 'Protocol ' + latest.protocolVersion;
    $('telemetry').dataset.state = 'ok';
    const result = stats.value;
    for (const name of ['created', 'locked', 'released', 'reclaimed']) {
      const counter = $('stat-' + name);
      const amount = name === 'created' ? integer(result.total_created) : xlm(result['total_' + name + '_stroops']);
      counter.textContent = amount;
      counter.classList.toggle('long', amount.length > 8);
      counter.title = 'get_stats · ledger ' + integer(stats.ledger);
    }
    show('rpc-message', '');
    renderReclaim();
  } catch (error) {
    $('ledger').textContent = 'RPC offline';
    $('telemetry').dataset.state = 'error';
    $('protocol').textContent = '';
    document.querySelectorAll('.metric strong').forEach(node => { node.textContent = '—'; });
    show('rpc-message', 'Live contract totals unavailable. Refresh to retry. ' + safeMessage(error));
  } finally {
    refreshing = $('refresh').disabled = false;
  }
}

// Proof table is pinned to the original deployment. Sandbox runs get their
// own downloadable receipt and never replace the six reference transactions.
const proofRows = [
  ['upload', 'Upload WASM', '—'], ['deploy', 'Deploy contract', '—'],
  ['create', 'Lock #1', '50 XLM'], ['release', 'Release #1', '50 XLM'],
  ['createExpired', 'Lock #2', '15 XLM'], ['reclaim', 'Reclaim #2', '15 XLM'],
];

function renderProof() {
  for (const [name, label, amount] of proofRows) {
    const tx = transactions[name];
    const row = element('tr');
    const link = element('td');
    link.append(external(`${EXPERT}/tx/${tx.hash}`, short(tx.hash, 7), tx.hash));
    const status = element('td', 'Checking');
    status.id = 'confirm-' + name;
    row.append(element('td', label), element('td', amount), element('td', integer(tx.ledger)),
      element('td', stroopsToXlm(tx.feeChargedStroops)), link, status);
    $('transactions').append(row);
  }
  $('tamper-proof').textContent = `Adding one space returned HashMismatch (#${proof.tamper.code}) at ledger ${integer(proof.tamper.ledger)}. Escrow #1 stayed open. This was a simulation, so no transaction was submitted.`;
}

async function verifyOnHorizon() {
  $('recheck').disabled = true;
  show('verification', 'Checking transaction hashes and ledgers on Horizon…');
  const checks = await Promise.allSettled(proofRows.map(async ([name]) => {
    const node = $('confirm-' + name);
    node.textContent = 'Checking';
    node.dataset.state = '';
    const tx = transactions[name];
    const remote = await horizonTx(tx.hash);
    check(remote.ledger === tx.ledger && remote.sourceAccount === tx.sourceAccount &&
      String(remote.feeChargedStroops) === tx.feeChargedStroops, 'Horizon confirmation mismatch.');
    node.replaceChildren(icon('check'), 'Verified');
    node.dataset.state = 'ok';
  }));
  let successes = 0;
  checks.forEach((result, i) => {
    if (result.status === 'fulfilled') successes++;
    else show('confirm-' + proofRows[i][0], 'Unverified', 'error');
  });
  show('verification', `${successes} of ${checks.length} original transactions confirmed on Horizon. ` +
    (successes === checks.length ? 'Open any hash in Stellar Expert.' : 'Retry to check the remaining transactions.'));
  $('recheck').disabled = false;
}

function detail(label, value, address = false, copyable = false) {
  const row = element('div');
  const dd = element('dd');
  if (address) {
    const type = value.startsWith('G') ? 'account' : 'contract';
    dd.append(external(`${EXPERT}/${type}/${value}`, short(value), value));
  } else if (copyable) {
    const code = element('code', short(value, 10));
    code.title = value;
    dd.append(code);
  } else dd.textContent = value;
  if (copyable) {
    const button = element('button', undefined, 'icon-button');
    button.title = 'Copy ' + label;
    button.setAttribute('aria-label', button.title);
    button.append(icon('copy'));
    button.addEventListener('click', () => copy(value, label));
    dd.append(button);
  }
  row.append(element('dt', label), dd);
  $('escrow-data').append(row);
}

let lookupToken = 0;
let previewToken = 0;
function knownPayload(id) {
  if (id === '1') return proof.milestone.deliverable;
  if (id === '2') return proof.expiry.deliverable;
  return sessionRecords.get(id)?.milestone.deliverable || '';
}

async function inspect(id) {
  const key = ++lookupToken;
  ++previewToken;
  inspected = null;
  $('lookup-id').value = id;
  $('escrow').hidden = true;
  $('inspector-status').dataset.state = '';
  $('inspector-status').lastElementChild.textContent = 'Reading';
  show('lookup-message', 'Reading the latest contract state…');
  for (const btn of document.querySelectorAll('[data-id]')) btn.setAttribute('aria-pressed', 'false');
  try {
    const response = await readEscrow(contractId, source, id);
    if (key !== lookupToken) return;
    const e = response.value;
    inspected = response;
    $('escrow-id').textContent = 'ESCROW #' + e.id;
    $('escrow-status').className = 'badge ' + e.status.toLowerCase();
    $('escrow-status').replaceChildren(icon({ Released: 'release', Reclaimed: 'refund', Open: 'lock' }[e.status]), e.status);
    $('escrow-amount').textContent = xlm(e.amount);
    $('escrow-title').textContent = e.title.replace(/S[A-Z2-7]{55}/g, '[redacted]');
    $('escrow-data').replaceChildren();
    detail('Client', e.client, true, true);
    detail('Agent', e.agent, true, true);
    detail('SHA-256', e.deliverable_hash, false, true);
    detail('Created', utc(e.created_at));
    detail('Deadline', utc(e.deadline));
    if (e.status !== 'Open') detail(e.status, utc(e.settled_at));
    $('read-ledger').textContent = 'Read at ledger ' + integer(response.ledger);
    // Share only a numeric ID. Each visit reads the on-chain state from scratch.
    $('permalink').href = '?escrow=' + e.id + '#inspector';
    $('permalink').setAttribute('aria-label', 'Permalink to escrow #' + e.id + ' (opens in a new tab)');
    const current = new URL(window.location.href);
    if (current.searchParams.has('escrow') && current.searchParams.get('escrow') !== e.id) {
      current.searchParams.set('escrow', e.id);
      history.replaceState(null, '', current);
    }
    $('preview-input').value = knownPayload(e.id);
    $('verify').open = false;
    $('compare').disabled = false;
    show('comparison', '');
    show('reclaim-result', '');
    renderReclaim();
    $('escrow').hidden = false;
    $('inspector-status').dataset.state = 'ok';
    $('inspector-status').lastElementChild.textContent = 'Live RPC';
    document.querySelector(`[data-id="${e.id}"]`)?.setAttribute('aria-pressed', 'true');
    show('lookup-message', '');
  } catch (error) {
    if (key !== lookupToken) return;
    const missing = error.errorName === 'NotFound';
    $('inspector-status').dataset.state = missing ? 'ok' : 'error';
    $('inspector-status').lastElementChild.textContent = missing ? 'Live RPC' : 'No record';
    show('lookup-message', missing ? `Escrow #${id} doesn’t exist. Try #1, #2 or Latest.` : safeMessage(error), 'error');
  }
}
function pendingSandbox(e) {
  const record = session?.receipt;
  return record?.mode === 'Sandbox' && !record.generatedAt && record.escrowId === e.id &&
    record.accounts?.client === e.client && !record.transactions.release;
}

function renderReclaim() {
  const e = inspected?.value;
  $('reclaim').hidden = !e || e.status !== 'Open' || latestTime <= Number(e.deadline) ||
    (wallet?.address !== e.client && !pendingSandbox(e));
  $('reclaim').disabled = running || connecting || !!session?.pendingHash;
}

async function refund() {
  if (!inspected || running || connecting || session?.pendingHash) return;
  const { id, client } = inspected.value;
  const sandbox = pendingSandbox(inspected.value);
  if (!sandbox && wallet?.address !== client) return;
  running = true;
  updateWallet();
  show('reclaim-result', sandbox ? 'Recovering the sandbox deposit…' : 'Review the refund in Freighter.');
  try {
    await requireTestnet();
    await verifyDeployment(contractId, source, proof.wasmHash);
    if (sandbox) {
      await session.recoverExpired();
      return;
    }
    const result = await reclaimEscrow(contractId, wallet, id);
    await Promise.all([inspect(id), refresh()]);
    if (session?.receipt.escrowId === id) {
      const record = session.receipt;
      record.outcome = 'refund';
      record.transactions.reclaim = result;
      record.escrow = inspected;
      record.generatedAt = new Date().toISOString();
      show('run-message', `Escrow #${id} reclaimed by the connected client.`, 'ok');
    }
    show('reclaim-result', `Reclaimed ${xlm(result.returnValue)} XLM before fees. `, 'ok');
    $('reclaim-result').append(external(result.explorerUrl, short(result.hash), result.hash));
  } catch (error) {
    show('reclaim-result', safeMessage(error), 'error');
  } finally {
    running = false;
    updateWallet();
  }
}

async function compare() {
  if (!inspected) return;
  const token = ++previewToken;
  const text = $('preview-input').value;
  const expected = inspected.value.deliverable_hash;
  $('compare').disabled = true;
  show('comparison', 'Computing the digest inside Soroban…');
  try {
    validatePublicText(text);
    const response = await previewHash(contractId, source, text);
    if (token !== previewToken) return;
    const same = response.value === expected;
    show('comparison', `${same ? 'Exact match' : 'Hash mismatch'} at ledger ${integer(response.ledger)}. `,
      same ? 'ok' : 'error');
    $('comparison').append(element('code', response.value));
  } catch (error) {
    if (token === previewToken) show('comparison', safeMessage(error), 'error');
  } finally {
    if (token === previewToken) $('compare').disabled = false;
  }
}

function clearPreview() {
  ++previewToken;
  $('compare').disabled = false;
  show('comparison', '');
}

function unfinished() {
  return !!(session?.pendingHash || (session?.receipt.transactions.create && !session.receipt.generatedAt));
}

function updateWallet() {
  const resuming = unfinished();
  const disabled = running || connecting || resuming;
  $('wallet-name').textContent = connecting ? 'Connecting…' : wallet ? short(wallet.address, 5) : 'Connect wallet';
  $('wallet').title = wallet ? 'Disconnect Freighter and use sandbox' : 'Connect Freighter on Testnet';
  $('sandbox').setAttribute('aria-pressed', String(!wallet));
  $('freighter-mode').setAttribute('aria-pressed', String(!!wallet));
  for (const id of ['wallet', 'sandbox', 'freighter-mode']) $(id).disabled = disabled;
  $('fields').disabled = disabled;
  $('refund-option').disabled = !!wallet;
  if (wallet && $('window').value === '12') $('window').value = '3600';
  const demo = !wallet && $('window').value === '12';
  $('run').disabled = running || connecting;
  $('run-label').textContent = running ? 'Working on Testnet…' : session?.pendingHash ? 'Check submitted transaction' :
    resuming ? 'Resume escrow #' + session.receipt.escrowId :
    wallet ? 'Review escrow in Freighter' : demo ? 'Run 12-second refund' : 'Run sandbox escrow';
  $('mode-description').textContent = wallet
    ? 'Your Testnet wallet locks XLM and pays the lock fee. A temporary agent receives the payout. Use test funds only.'
    : demo ? 'Keep this tab open. The sandbox client signs a refund once ledger time passes the deadline.'
      : 'Friendbot funds two temporary wallets.';
  if (!session) resetSteps(demo);
  renderReclaim();
}

async function chooseWallet(enabled) {
  if (connecting || running) return;
  if (!enabled) {
    wallet = null;
    updateWallet();
    return;
  }
  if (wallet) return;
  connecting = true;
  updateWallet();
  try {
    const api = window.freighterApi || freighter;
    wallet = await connectFreighter(api, fee => {
      const note = `Review in Freighter. Maximum network fee ${xlm(fee)} Testnet XLM.`;
      if ($('reclaim').hidden) show('run-message', note);
      else show('reclaim-result', note);
    });
    toast('Connected to Freighter on Stellar Testnet.');
  } catch (error) {
    wallet = null;
    toast(safeMessage(error));
  } finally {
    connecting = false;
    updateWallet();
  }
}

let digestToken = 0;
async function updateDigest() {
  const key = ++digestToken;
  $('probe').disabled = true;
  try {
    const text = $('payload').value;
    validatePublicText(text);
    const [digest, changed] = await Promise.all([sha256Hex(text), sha256Hex(text + ' ')]);
    if (key !== digestToken) return;
    $('digest').textContent = 'SHA-256 · ' + short(digest, 6);
    $('digest').title = digest;
    $('hash-clean').textContent = short(digest, 12);
    $('hash-clean').title = digest;
    $('hash-changed').textContent = short(changed, 12);
    $('hash-changed').title = changed;
    $('probe').disabled = false;
    show('probe-state', 'Local SHA-256 preview. Check both hashes on Testnet without a wallet.');
  } catch {
    $('digest').textContent = 'Check payload';
    $('digest').removeAttribute('title');
    for (const id of ['hash-clean', 'hash-changed']) {
      $(id).textContent = '—';
      $(id).removeAttribute('title');
    }
    show('probe-state', 'Use a public test payload to compare hashes.', 'error');
  }
}

async function probe() {
  const key = digestToken;
  $('probe').disabled = true;
  show('probe-state', 'Simulating both byte sequences in the deployed contract…');
  try {
    const text = $('payload').value;
    validatePublicText(text);
    const [original, changed] = await Promise.all([text, text + ' '].map(input => previewHash(contractId, source, input)));
    if (key !== digestToken) return;
    check(original.value === $('hash-clean').title && changed.value === $('hash-changed').title &&
      original.value !== changed.value, 'Hash verification failed.');
    const ledgers = [...new Set([original.ledger, changed.ledger])].map(integer);
    show('probe-state', 'Both digests confirmed by WASM. One space changes the hash. Ledger ' + ledgers.join(' / ') + '.', 'ok');
  } catch (error) {
    if (key === digestToken) show('probe-state', safeMessage(error), 'error');
  } finally {
    if (key === digestToken) $('probe').disabled = false;
  }
}

const stepNodes = [...document.querySelectorAll('#steps li')];
const stepLabels = stepNodes.map(li => li.children[1].textContent);
const stepNotes = stepNodes.map(li => li.lastElementChild.textContent);
let activeStep = 0;
function formatSteps(refund) {
  const steps = refund ? ['fund', 'create', 'wait', 'reclaim'] : ['fund', 'create', 'tamper', 'release'];
  const labels = refund ? ['Fund wallets', 'Lock XLM', 'Wait for expiry', 'Refund client'] : stepLabels;
  const notes = refund ? ['Friendbot', 'Create escrow', 'Ledger time', 'Client signature'] : stepNotes;
  stepNodes.forEach((li, i) => {
    li.dataset.step = steps[i];
    li.children[1].textContent = labels[i];
  });
  return { steps, notes };
}

function resetSteps(refund) {
  const { notes } = formatSteps(refund);
  stepNodes.forEach((li, i) => {
    li.dataset.state = '';
    li.firstElementChild.textContent = String(i + 1);
    li.lastElementChild.textContent = notes[i];
  });
}

function progress(stage, message) {
  const receipt = session.receipt;
  const refund = receipt.outcome === 'refund';
  const { steps, notes } = formatSteps(refund);
  const index = steps.indexOf(stage);
  activeStep = index < 0 ? steps.length : index;
  stepNodes.forEach((li, i) => {
    const note = li.lastElementChild;
    const done = i < activeStep;
    li.dataset.state = done ? 'ok' : i === activeStep ? 'active' : '';
    li.firstElementChild.replaceChildren(done ? icon('check') : String(i + 1));
    const tx = receipt.transactions[steps[i]];
    if (done && tx) {
      note.replaceChildren(external(tx.explorerUrl, 'Ledger ' + integer(tx.ledger), tx.hash));
    } else if (done && i === 2) note.textContent = refund ? 'Deadline passed' : 'HashMismatch · blocked';
    else if (done && i === 0) note.textContent = 'Ready';
    else note.textContent = i === activeStep ? 'In progress' : notes[i];
  });
  show('run-message', message, stage === 'done' ? 'ok' : '');
  if (stage === 'done' || (receipt.escrowId && !sessionRecords.has(receipt.escrowId))) {
    const id = receipt.escrowId;
    sessionRecords.set(id, receipt);
    $('session-links').hidden = false;
    $('inspect-run').lastChild.textContent = 'Inspect #' + id;
    inspect(id);
    refresh();
  }
}

async function run(event) {
  event.preventDefault();
  if (running || connecting) return;
  const resume = unfinished();
  try {
    if (!resume) {
      session = createRun(proof, {
        title: $('title').value, amount: $('amount').value, seconds: Number($('window').value),
        payload: $('payload').value,
      }, wallet, progress);
      $('session-links').hidden = true;
    }
    running = true;
    updateWallet();
    const pending = session.run();
    $('steps').scrollIntoView({ block: 'nearest' });
    await pending;
  } catch (error) {
    if (running && activeStep < stepNodes.length) {
      stepNodes[activeStep].dataset.state = 'error';
      stepNodes[activeStep].lastElementChild.textContent = 'Stopped';
    }
    const id = session?.receipt.escrowId;
    const open = id && !session.receipt.generatedAt;
    if (session?.pendingHash) {
      const hash = session.pendingHash;
      show('run-message', 'Confirmation interrupted. Check the original transaction without signing it again. ', 'error');
      $('run-message').append(external(`${EXPERT}/tx/${hash}`, short(hash), hash));
    } else {
      show('run-message', safeMessage(error) + (open ? ` Escrow #${id} is recorded. Inspect it before retrying.` : ''), 'error');
    }
    if (open) {
      $('session-links').hidden = false;
      inspect(id);
    }
  } finally {
    running = false;
    updateWallet();
  }
}

$('title').value = proof.milestone.title;
function updateTitle() {
  $('title-preview').textContent = $('title').value.replace(/S[A-Z2-7]{55}/g, '[redacted]') || 'Milestone & deliverable';
}
updateTitle();
$('title').addEventListener('input', updateTitle);
$('run-form').addEventListener('invalid', event => {
  const details = event.target.closest('details');
  if (details) details.open = true;
}, true);
$('payload').value = proof.milestone.deliverable;
$('payload').addEventListener('input', updateDigest);
$('probe').addEventListener('click', probe);
$('run-form').addEventListener('submit', run);
$('window').addEventListener('change', () => {
  if (session?.receipt.generatedAt) {
    session = null;
    $('session-links').hidden = true;
    show('run-message', '');
  }
  updateWallet();
  if (session && !session.receipt.escrowId) resetSteps($('window').value === '12');
});
$('wallet').addEventListener('click', () => chooseWallet(!wallet));
$('sandbox').addEventListener('click', () => chooseWallet(false));
$('freighter-mode').addEventListener('click', () => chooseWallet(true));
$('inspect-run').addEventListener('click', () => {
  inspect(session.receipt.escrowId);
  $('inspector').scrollIntoView({ block: 'start' });
});
$('save-run').addEventListener('click', () => download(session.receipt, 'escrow-' + session.receipt.escrowId));
$('record').addEventListener('click', () => {
  if (inspected) download({ contractId, ...inspected }, 'record-' + inspected.value.id);
});
$('lookup').addEventListener('submit', event => {
  event.preventDefault();
  inspect($('lookup-id').value.trim());
});
document.querySelectorAll('[data-id]').forEach(btn => btn.addEventListener('click', () => inspect(btn.dataset.id)));
$('latest').addEventListener('click', async () => {
  const previous = lookupToken;
  $('latest').disabled = true;
  try {
    const stats = await readStats(contractId, source);
    if (previous === lookupToken) await inspect(stats.value.total_created);
  } catch (error) {
    toast(safeMessage(error));
  } finally {
    $('latest').disabled = false;
  }
});
$('compare').addEventListener('click', compare);
$('preview-input').addEventListener('input', clearPreview);
$('restore').addEventListener('click', () => {
  $('preview-input').value = knownPayload(inspected.value.id);
  clearPreview();
});
$('mutate').addEventListener('click', () => {
  $('preview-input').value += ' ';
  compare();
});
$('reclaim').addEventListener('click', refund);
$('recheck').addEventListener('click', verifyOnHorizon);
$('refresh').addEventListener('click', refresh);
window.addEventListener('beforeunload', event => {
  if (running || unfinished()) {
    event.preventDefault();
    event.returnValue = true;
  }
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
setupContract();
renderProof();
updateDigest();
updateWallet();
refresh();
const requested = new URLSearchParams(location.search).get('escrow') ?? '1';
inspect(/^[1-9]\d{0,19}$/.test(requested) ? requested : '');
verifyOnHorizon();
setInterval(() => { if (!document.hidden) refresh(); }, 20000);
