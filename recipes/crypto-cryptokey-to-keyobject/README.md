---
authors: Samar-111
---

# DEP0203: Wrap extractable `CryptoKey` arguments with `KeyObject.from()`

Node.js 27 moves DEP0203 and DEP0204 to End-of-Life: legacy `node:crypto` APIs reject `CryptoKey` arguments directly. This codemod wraps statically extractable `CryptoKey` arguments passed to legacy `node:crypto` APIs (`createHmac()`, `createCipheriv()`, `createDecipheriv()`, `sign()`, and `verify()`, including `{ key }` overloads) with `KeyObject.from()`.

## Usage

Run this codemod with:

```sh
npx codemod @nodejs/crypto-cryptokey-to-keyobject
```

## Examples

### Example 1

Wrap an extractable `CryptoKey` imported via `webcrypto.subtle.importKey()`:

```diff
-import { createHmac, webcrypto } from 'node:crypto';
+import { createHmac, KeyObject, webcrypto } from 'node:crypto';

 const key = await webcrypto.subtle.importKey(
   'raw',
   new Uint8Array(32),
   { name: 'HMAC', hash: 'SHA-256' },
   true,
   ['sign'],
 );

-const digest = createHmac('sha256', key).update('hello').digest('hex');
+const digest = createHmac('sha256', KeyObject.from(key)).update('hello').digest('hex');
```

## Notes

### Limitations

- Keys created with `extractable: false` or dynamic/unknown extractability are left unchanged because `KeyObject.from()` rejects non-extractable `CryptoKey` objects; those require manual migration to Web Crypto.
- Keys that are reassigned or passed through unknown helper functions are skipped conservatively.