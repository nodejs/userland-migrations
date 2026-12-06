const { createCipheriv, webcrypto, KeyObject: CryptoKeyObject } = require('node:crypto');

class KeyObject {}

async function run(iv) {
  const aesKey = await webcrypto.subtle.generateKey(
    { name: 'AES-CBC', length: 256 },
    true,
    ['encrypt'],
  );
  return createCipheriv('aes-256-cbc', CryptoKeyObject.from(aesKey), iv);
}