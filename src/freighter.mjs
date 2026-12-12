import { Keypair, Networks, StrKey, TransactionBuilder } from '@stellar/stellar-base';
import { check, normalize } from './soroban.mjs';

// Support both the injected API and the official @stellar/freighter-api bridge.
function unwrap(result) {
  check(result && !result.error, 'Freighter declined or could not complete the request.');
  return result;
}

async function checkNetwork(api) {
  const info = unwrap(await api.getNetwork());
  const testnet = typeof info === 'string'
    ? info === 'TESTNET'
    : info.networkPassphrase === Networks.TESTNET;
  check(testnet, 'Switch Freighter to Stellar Testnet and reconnect.');
}

export async function connectFreighter(api, onReview = () => {}) {
  const connection = await Promise.race([
    api?.isConnected?.(), new Promise(resolve => setTimeout(() => resolve(false), 1200)),
  ]);
  check(connection === true || (connection?.isConnected === true && !connection.error),
    'Freighter was not detected. Sandbox is ready without an extension.');
  const result = unwrap(await (api.requestAccess ? api.requestAccess() : api.getPublicKey()));
  const address = typeof result === 'string' ? result : result.address;
  check(StrKey.isValidEd25519PublicKey(address), 'Freighter did not return a Stellar account.');
  await checkNetwork(api);
  return {
    address,
    async sign(tx) {
      check(tx.networkPassphrase === Networks.TESTNET && tx.source === address, 'Wallet transaction mismatch.');
      await checkNetwork(api);
      if (api.getAddress) {
        const current = unwrap(await api.getAddress());
        check((current.address ?? current) === address, 'Freighter account changed. Reconnect your wallet.');
      }
      onReview(tx.fee);
      const result = unwrap(await api.signTransaction(tx.toXDR(), {
        networkPassphrase: Networks.TESTNET, network: 'TESTNET', address, accountToSign: address,
      }));
      const xdr = typeof result === 'string' ? result : result.signedTxXdr;
      const signed = TransactionBuilder.fromXDR(xdr, Networks.TESTNET);
      check(normalize(signed.hash()) === normalize(tx.hash()), 'Freighter returned a different transaction.');
      const publicKey = Keypair.fromPublicKey(address);
      check(signed.signatures.some(sig => publicKey.verify(tx.hash(), sig.signature())),
        'Missing signature from the connected Freighter account.');
      return signed;
    },
  };
}
