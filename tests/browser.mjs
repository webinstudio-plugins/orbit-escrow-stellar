import assert from 'node:assert/strict';
import { mkdir, readFile } from 'node:fs/promises';
import { chromium } from 'playwright-core';
import { serve } from '../scripts/serve.mjs';
import { runWalletFixture } from './wallet-fixture.mjs';
import { safeMessage, horizonTx } from '../src/soroban.mjs';

const live = process.argv.includes('--live');
const sandbox = process.argv.includes('--sandbox');
const proof = JSON.parse(await readFile(new URL('../testnet-proofs.json', import.meta.url)));
const out = '.orbit-local/' + (live ? 'pages' : 'preview');
const chromiumOptions = {
  channel: process.env.CHROME_CHANNEL || 'chrome', headless: true,
  args: ['--disable-gpu', '--disable-gpu-compositing', '--disable-webgl', '--disable-3d-apis'],
};

async function verify(page) {
  const errors = [];
  const sent = [];
  page.on('pageerror', error => errors.push(safeMessage(error)));
  page.on('console', message => {
    if (message.type() === 'error') errors.push(safeMessage({ message: message.text() }));
  });
  page.on('request', request => {
    if (request.method() === 'POST' && request.url().startsWith(proof.sorobanUrl)) {
      const json = request.postDataJSON();
      sent.push(json.method);
    }
  });
  const result = await page.goto(live ? 'https://webinstudio-plugins.github.io/orbit-escrow-stellar/' : preview.url);
  assert.equal(result.status(), 200);
  page.setDefaultTimeout(45000);
  const displayed = async (selector, text) => page.waitForFunction(
    ([sel, expected]) => document.querySelector(sel)?.textContent.includes(expected), [selector, text],
  );
  const byId = name => page.locator('#' + name);
  const text = name => byId(name).textContent();
  const click = name => byId(name).click();

  await Promise.all([
    displayed('#verification', '6 of 6'), displayed('#ledger', 'Ledger'),
    displayed('#escrow-status', 'Released'), page.evaluate(() => document.fonts.ready),
  ]);
  assert.equal(await byId('contract-link').getAttribute('href'), proof.contractUrl);
  assert.equal(await text('escrow-amount'), '50');
  assert.match(await text('protocol'), /^Protocol \d+$/);
  assert.ok(Number((await text('stat-created')).replaceAll(',', '')) >= 2);
  assert.equal(await page.locator('#transactions [data-state=ok]').count(), 6);
  assert.equal(await page.locator('#transactions a').count(), 6);
  // Run the accessibility engine as test code. No production CSP exceptions.
  await page.evaluate(await readFile('node_modules/axe-core/axe.min.js', 'utf8'));
  const violations = [];
  for (const [width, height] of [[1440, 900], [1280, 800], [1024, 768], [820, 1180],
    [768, 1024], [600, 900], [390, 844], [360, 800], [320, 720]]) {
    await page.setViewportSize({ width, height });
    await page.waitForTimeout(180);
    const layout = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      runBottom: Math.ceil(document.querySelector('#run').getBoundingClientRect().bottom),
      headingLines: Math.round(document.querySelector('h1').clientHeight / parseFloat(getComputedStyle(document.querySelector('h1')).lineHeight)),
    }));
    assert.ok(layout.scrollWidth <= width && layout.headingLines === 1, 'Overflow at ' + width);
    if (width === 1440) assert.ok(layout.runBottom <= height, 'Run button below desktop fold');
    await page.screenshot({ path: out + '/' + width + '.png' });
    if ([390, 1440].includes(width)) {
      await page.screenshot({ path: out + '/' + width + '-full.png', fullPage: true });
      const findings = await page.evaluate(async () => {
        const audit = await window.axe.run(document, { runOnly: {
          type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'best-practice'],
        } });
        return audit.violations.map(v => [v.id, v.nodes.slice(0, 3).map(n => [n.target, n.failureSummary])]);
      });
      violations.push(...findings);
    }
    console.log('Checked', width, height, 'CTA bottom', layout.runBottom);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await click('wallet');
  await displayed('#toast', 'Sandbox');
  assert.equal(await byId('sandbox').getAttribute('aria-pressed'), 'true');
  await click('probe');
  await displayed('#probe-state', 'Both digests confirmed');
  assert.equal(await byId('hash-clean').getAttribute('title'), proof.milestone.sha256);
  assert.equal(await byId('hash-changed').getAttribute('title'), proof.tamper.tamperedSha256);
  await page.locator('[data-id="2"]').click();
  await displayed('#escrow-status', 'Reclaimed');
  assert.equal(await text('escrow-amount'), '15');
  assert.equal(await byId('permalink').getAttribute('href'), '?escrow=2#inspector');
  const [shared] = await Promise.all([page.waitForEvent('popup'), click('permalink')]);
  shared.on('pageerror', error => errors.push(safeMessage(error)));
  shared.on('console', message => {
    if (message.type() === 'error') errors.push(safeMessage({ message: message.text() }));
  });
  await shared.locator('#escrow-status.reclaimed').waitFor({ state: 'visible' });
  assert.equal(await shared.locator('#escrow-id').textContent(), 'ESCROW #2');
  assert.equal(await shared.locator('#escrow-amount').textContent(), '15');
  await shared.locator('[data-id="1"]').click();
  await shared.locator('#escrow-status.released').waitFor({ state: 'visible' });
  assert.equal(new URL(shared.url()).search, '?escrow=1');
  await shared.close();
  await byId('lookup-id').fill('999999999999');
  await click('inspect');
  await displayed('#lookup-message', 'doesn’t exist');
  assert.equal(await byId('escrow').isHidden(), true);
  await click('latest');
  await byId('escrow').waitFor({ state: 'visible' });
  await page.locator('[data-id="1"]').click();
  await displayed('#escrow-id', 'ESCROW #1');
  await byId('escrow').waitFor({ state: 'visible' });
  await page.locator('#verify summary').click();
  await click('compare');
  await displayed('#comparison', 'Exact match');
  assert.ok((await text('comparison')).includes(proof.milestone.sha256));
  await click('mutate');
  await displayed('#comparison', 'Hash mismatch');
  assert.ok((await text('comparison')).includes(proof.tamper.tamperedSha256));
  await click('restore');
  assert.equal(await byId('preview-input').inputValue(), proof.milestone.deliverable);
  await page.locator('#verify summary').click();
  const record = await capture(page, 'record');
  assert.deepEqual(record.value, proof.escrows['1'].value);
  await click('recheck');
  await displayed('#verification', '6 of 6');
  await byId('amount').fill('1.00000001');
  await click('run');
  await displayed('#run-message', 'Invalid XLM');
  assert.ok(sent.includes('simulateTransaction'));
  assert.ok(!sent.includes('sendTransaction'));
  assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
  console.log('Wallet fallback, records, missing ID, exact and modified hash, export and amount validation passed.');

  await byId('window').selectOption('12');
  assert.equal(await text('run-label'), 'Run 12-second refund');
  assert.equal(await page.locator('[data-step="reclaim"] span:nth-child(2)').textContent(), 'Refund client');
  await byId('window').selectOption('3600');
  assert.equal(await text('run-label'), 'Run sandbox escrow');
  assert.equal(await page.locator('[data-step="tamper"] span:nth-child(2)').textContent(), 'Test tampering');

  if (sandbox) {
    await page.setViewportSize({ width: 1440, height: 900 });
    await byId('amount').fill('50');
    await click('run');
    await byId('run-message').waitFor({ state: 'visible' });
    await page.waitForFunction(() => ['ok', 'error'].includes(document.querySelector('#run-message').dataset.state),
      undefined, { timeout: 240000 });
    console.log('Sandbox', safeMessage({ message: await text('run-message') }));
    assert.equal(await byId('run-message').getAttribute('data-state'), 'ok');
    const receipt = await capture(page, 'save-run');
    assert.equal(receipt.outcome, 'release');
    assert.equal(receipt.tamper.error, 'OrbitError::HashMismatch');
    assert.equal(receipt.tamper.after.value.status, 'Open');
    assert.equal(receipt.escrow.value.status, 'Released');
    assert.equal(receipt.agentNetXlm, '50.0000000');
    assert.equal(receipt.transactions.release.returnValue, proof.milestone.sha256);
    assert.equal(receipt.contractId, proof.contractId);
    for (const tx of Object.values(receipt.transactions)) {
      const confirmed = await horizonTx(tx.hash);
      assert.equal(confirmed.ledger, tx.ledger);
      console.log('Sandbox tx', tx.hash, tx.ledger);
    }
    await displayed('#escrow-id', 'ESCROW #' + receipt.escrowId);
    await displayed('#escrow-status', 'Released');
    await page.screenshot({ path: out + '/settled.png', fullPage: true });
    assert.ok(sent.filter(method => method === 'sendTransaction').length >= 2);
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
  }
  if (process.argv.includes('--refund')) {
    await page.setViewportSize({ width: 390, height: 844 });
    await byId('window').selectOption('12');
    await byId('amount').fill('15');
    assert.equal(await text('run-label'), 'Run 12-second refund');
    await click('run');
    await page.waitForFunction(() => ['ok', 'error'].includes(document.querySelector('#run-message').dataset.state),
      undefined, { timeout: 240000 });
    console.log('Sandbox refund', safeMessage({ message: await text('run-message') }));
    assert.equal(await byId('run-message').getAttribute('data-state'), 'ok');
    const receipt = await capture(page, 'save-run', 'refund-run');
    const { transactions, escrow, milestone, accounts } = receipt;
    assert.equal(receipt.outcome, 'refund');
    assert.equal(receipt.contractId, proof.contractId);
    assert.equal(receipt.clientNetXlm, '15.0000000');
    assert.equal(escrow.value.status, 'Reclaimed');
    assert.equal(escrow.value.amount, '150000000');
    assert.equal(milestone.deadline - Number(receipt.baseLedger.closeTime), 12);
    assert.ok(Number(receipt.eligible.closeTime) > milestone.deadline);
    assert.ok(Number(escrow.value.settled_at) > milestone.deadline);
    assert.equal(transactions.reclaim.sourceAccount, accounts.client);
    assert.equal(transactions.reclaim.feeAccount, accounts.agent);
    assert.equal(transactions.reclaim.feeBump, true);
    assert.equal(transactions.reclaim.returnValue, '150000000');
    assert.equal(transactions.release, undefined);
    for (const tx of Object.values(transactions)) {
      assert.equal((await horizonTx(tx.hash)).ledger, tx.ledger);
      console.log('Refund tx', tx.hash, tx.ledger);
    }
    await displayed('#escrow-id', 'ESCROW #' + receipt.escrowId);
    await displayed('#escrow-status', 'Reclaimed');
    assert.equal(await page.locator('#steps [data-state=ok]').count(), 4);
    assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
    await page.screenshot({ path: out + '/refunded.png', fullPage: true });
  }
  if (process.argv.includes('--wallet-fixture')) await runWalletFixture(page, proof, capture);
  assert.deepEqual(errors, [], 'Console or page errors: ' + JSON.stringify(errors));
  if (violations.length) console.log('Accessibility findings', JSON.stringify(violations.slice(0, 6)));
  assert.equal(violations.length, 0, 'Review automated accessibility findings.');
  console.log('Zero console errors and zero automated accessibility violations.');
}

async function capture(page, id, name = id) {
  const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#' + id).click()]);
  await download.saveAs(out + '/' + name + '.json');
  const data = await readFile(out + '/' + name + '.json', 'utf8');
  assert.ok(!/S[A-Z2-7]{55}/.test(data));
  return JSON.parse(data);
}

await mkdir(out, { recursive: true });
const preview = live ? null : await serve();
let browser, page;
try {
  browser = await chromium.launch(chromiumOptions);
  page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  await verify(page);
} catch (error) {
  if (page) {
    await page.screenshot({ path: out + '/failure.png', fullPage: true }).catch(() => {});
    const status = await page.locator('#run-message').textContent({ timeout: 1500 }).catch(() => '');
    if (status) console.error(safeMessage({ message: status }));
  }
  console.error(String(error.stack).replace(/S[A-Z2-7]{55}/g, '[redacted]').slice(0, 1200));
  process.exitCode = 1;
} finally {
  await browser?.close();
  preview?.server.close();
}
