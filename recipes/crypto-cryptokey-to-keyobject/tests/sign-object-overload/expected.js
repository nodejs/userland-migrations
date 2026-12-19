import { constants, sign, webcrypto, KeyObject } from 'node:crypto';

const hmacKey = await webcrypto.subtle.importKey(
  'raw',
  new Uint8Array(32),
  { name: 'HMAC', hash: 'SHA-256' },
  true,
  ['sign'],
);

const sig = sign(null, Buffer.from('hi'), {
  key: KeyObject.from(hmacKey),
  padding: constants.RSA_PKCS1_PSS_PADDING,
});