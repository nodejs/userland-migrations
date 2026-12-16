import { createHmac, webcrypto } from 'node:crypto';

const key = await webcrypto.subtle.importKey(
  'raw',
  new Uint8Array(32),
  { name: 'HMAC', hash: 'SHA-256' },
  false,
  ['sign'],
);

const digest = createHmac('sha256', key).update('hello').digest('hex');