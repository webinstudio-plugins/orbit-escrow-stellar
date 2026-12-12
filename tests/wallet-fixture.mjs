// A deterministic API boundary with a real, in-memory Testnet signer. This
// exercises the Freighter path without controlling a user's wallet extension.
import assert from 'node:assert/strict';
import { Address, Networks, TransactionBuilder } from '@stellar/stellar-sdk';
import { fromVal, horizonTx, makeFundedSigner } from '../src/soroban.mjs';
import { xlmToStroops } from '../src/escrow-core.mjs';

export async function runWalletFixture(page, proof, capture) {
  const home = new URL(page.url());
  assert.equal(home.hostname, '127.0.0.1');
  const signer = await makeFundedSigner();
  let calls = 0;
  await page.exposeFunction('signFixture', async (envelope, options) => {
    assert.equal(++calls, 1);
    assert.equal(options.networkPassphrase, Networks.TESTNET);
    assert.equal(options.address, signer.address);
    const tx = TransactionBuilder.fromXDR(envelope, Networks.TESTNET);
    assert.equal(tx.source, signer.address);
    assert.equal(tx.operations.length, 1);
    const invoke = tx.operations[0].func.invokeContract();
    assert.equal(Address.fromScAddress(invoke.contractAddress()).toString(), proof.contractId);
    assert.equal(invoke.functionName().toString(), 'create_escrow');
    const [client, , token, amount, digest] = invoke.args().map(fromVal);
    assert.equal(client, signer.address);
    assert.equal(token, proof.nativeXlmSac);
    assert.equal(amount, '10000000');
    assert.equal(digest, proof.milestone.sha256);
    return { signedTxXdr: (await signer.sign(tx)).toXDR(), signerAddress: signer.address };
  });
  await page.addInitScript(({ address, networkPassphrase }) => {
    window.freighterApi = {
      isConnected: async () => ({ isConnected: true }),
      requestAccess: async () => ({ address }),
      getAddress: async () => ({ address }),
      getNetwork: async () => ({ networkPassphrase }),
      signTransaction: (tx, options) => window.signFixture(tx, options),
    };
  }, { address: signer.address, networkPassphrase: Networks.TESTNET });
  await page.reload();
  await page.click('#wallet');
  await page.waitForSelector('#freighter-mode[aria-pressed=true]');
  await page.fill('#amount', '1');
  await page.click('#run');
  await page.waitForFunction(() => ['ok', 'error'].includes(document.querySelector('#run-message').dataset.state),
    undefined, { timeout: 240000 });
  assert.equal(await page.getAttribute('#run-message', 'data-state'), 'ok');
  const record = await capture(page, 'save-run');
  assert.equal(record.mode, 'Freighter');
  assert.equal(record.accounts.client, signer.address);
  assert.equal(calls, 1);
  assert.equal(record.escrow.value.status, 'Released');
  assert.equal(record.tamper.code, 8);
  const { create, release } = record.transactions;
  assert.equal(create.sourceAccount, signer.address);
  assert.equal(release.sourceAccount, record.accounts.agent);
  assert.equal(xlmToStroops(record.agentNetXlm) + BigInt(release.feeChargedStroops), 10000000n);
  await Promise.all([horizonTx(create.hash), horizonTx(release.hash)]);
  console.log('Injected Freighter fixture, real Testnet release', record.escrowId, create.hash, release.hash);
  await page.click('#wallet');
  assert.equal(await page.getAttribute('#sandbox', 'aria-pressed'), 'true');
}
