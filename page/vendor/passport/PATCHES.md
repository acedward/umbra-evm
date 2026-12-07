# Changes of `browser.patch`

Each change replaces a Node-only API with one a browser has, and keeps every exported signature, byte layout and
derivation. `page/test/unit/` checks the patched modules against Passport's own Node versions (fixed vectors and
cross-opening both ways).

| File | Node API | Browser replacement |
|---|---|---|
| `src/wallet/inbox.ts` | `node:crypto` X25519 over DER-wrapped raw keys (`generateKeyPairSync`, `createPrivateKey`, `createPublicKey`, `diffieHellman`), `hkdfSync`, AES-256-GCM (`createCipheriv`, `createDecipheriv`), `randomBytes`; `node:buffer` | `@noble/curves` `x25519`, `@noble/hashes` `hkdf` with `sha256`, `@noble/ciphers` `gcm`, `crypto.getRandomValues`; `Uint8Array` only. All synchronous, as before. The 192-byte entry layout, the HKDF info and the associated data are unchanged. |
| `src/wallet/signer.ts` | `createHash('sha256')`, `randomBytes`, `Buffer.from(…, 'ascii' / 'utf8')` | `@noble/hashes` `sha256`, `crypto.getRandomValues`, `TextEncoder` (tags stay ASCII-only) |
| `src/wallet/recovery.ts` | `createHash('sha512')`, AES-256-GCM, `randomBytes`, `Buffer.concat` | `@noble/hashes` `sha512`, `@noble/ciphers` `gcm`, `crypto.getRandomValues`. The 64-byte wrap layout is unchanged. |
| `src/wallet/capture.ts` | the `ws` package; `process.env.INDEXER_URL`, `MIDNIGHT_INDEXER_URL`, `INDEXER_WS_URL`; `NodeJS.Timeout` | the global `WebSocket`; `configureIndexer({ queryUrl, wsUrl })` sets the two endpoints (default: a local indexer at `localhost:8088`); a socket closed before the replay finishes rejects |
| `src/wallet/wave-deploy.ts` | `process.env.VERIFIER_BYTE_BUDGET`, `process.env.TX_TTL_MS` | read through `globalThis.process?.env`; a browser gets the defaults (15,000 bytes, 60 s) |
| `src/wallet/contract.ts` | imports the compiled contract by the relative path `../../contracts/managed/…` | imports `passport-managed/…`, a build alias for the compiled `contracts/managed` folder of the Passport build |
