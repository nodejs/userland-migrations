import { createHmac, webcrypto, KeyObject } from 'node:crypto';

const key = await webcrypto.subtle.importKey(
  'raw',
  new Uint8Array(32),
  { name: 'HMAC', hash: 'SHA-256' },
  true,
  ['sign'],
);

const digest = createHmac('sha256', KeyObject.from(key)).update('hello').digest('hex');