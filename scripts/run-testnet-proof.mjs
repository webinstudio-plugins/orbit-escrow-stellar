import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { executeLiveTestnetEscrow } from '../src/escrow-core.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

async function main() {
  console.log('=== OrbitEscrow: Live Stellar Testnet End-to-End Proof ===');
  const receipt = await executeLiveTestnetEscrow({
    milestoneId: 'MS-01-ORBIT-AUDIT',
    amountXlm: '50',
    windowSeconds: 86400,
    deliverablePayload: JSON.stringify(
      {
        project: 'OrbitEscrow',
        milestoneId: 'MS-01-ORBIT-AUDIT',
        deliverable: 'Autonomous Stellar Milestone Settlement Spec v1.0',
        network: 'Stellar Testnet',
        nativeAssetContract: 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC',
      },
      null,
      2,
    ),
    onProgress: (stage, message) => {
      console.log(`[${stage}] ${message}`);
    },
  });

  const rootProofPath = path.join(ROOT_DIR, 'testnet-proofs.json');
  const docsProofPath = path.join(ROOT_DIR, 'docs', 'testnet-proofs.json');

  await fs.mkdir(path.dirname(docsProofPath), { recursive: true });
  const serialized = JSON.stringify(receipt, null, 2) + '\n';
  await fs.writeFile(rootProofPath, serialized, 'utf8');
  await fs.writeFile(docsProofPath, serialized, 'utf8');

  console.log('\n=== LIVE TESTNET PROOF CAPTURED ===');
  console.log('Client Public Key :', receipt.accounts.clientPublicKey);
  console.log('Agent Public Key  :', receipt.accounts.agentPublicKey);
  console.log('Claimable Balance :', receipt.claimableBalanceId);
  console.log('Lock TX #1 Hash   :', receipt.transactions.lockTx.hash);
  console.log('Lock TX #1 URL    :', receipt.transactions.lockTx.explorerUrl);
  console.log('Settle TX #2 Hash :', receipt.transactions.settleTx.hash);
  console.log('Settle TX #2 URL  :', receipt.transactions.settleTx.explorerUrl);
  console.log('Soroban Ledger #  :', receipt.sorobanTelemetry.latestLedger.sequence);
  console.log('Agent Final XLM   :', receipt.accounts.agentFinalXlm);
  console.log('Saved to          :', rootProofPath, 'and', docsProofPath);
}

main().catch((err) => {
  console.error('Live Testnet Proof failed:', err);
  process.exitCode = 1;
});
