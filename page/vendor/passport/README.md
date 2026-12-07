# Vendored Midnight Passport client

`src/wallet/` holds the client modules of [Midnight Passport](https://github.com/midnightntwrk/passport) PR 188 at
`c20d05dc58ba50d862eddefd9f937e7fe394a120`, as `passport-port/passport-0.36.patch` leaves them (Compact 0.36.1,
compact-runtime 0.21.0, compact-js 3.0.2, midnight-js 5.0.1, ledger-v9 1.0.2), with `browser.patch` applied so that
they run in a browser. `LICENCE` is Passport's licence (Apache License 2.0); it covers these files and the changes to
them. `PATCHES.md` lists each change of `browser.patch` and its reason.

The compiled contract is not copied. The page reads it from the Passport build it is built against, through the
build alias `passport-managed` (see `page/scripts/vendor-passport.mjs --link`).

Never edit the files in `src/wallet/` by hand. Change `browser.patch`, or regenerate it from edited copies, and check
the result:

```sh
cd page
node scripts/vendor-passport.mjs --write <passport-0.36>       # source + browser.patch -> vendor/passport/
node scripts/vendor-passport.mjs --make-patch <passport-0.36>  # vendor/passport/ - source -> browser.patch
node scripts/vendor-passport.mjs --check <passport-0.36>       # fails if vendor/passport/ != source + browser.patch
```

`<passport-0.36>` is a Passport tree built as `passport-port/README.md` describes (or `$PASSPORT_DIR`).
