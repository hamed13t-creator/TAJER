# TAJER regression tests (audit)

Not shipped with the app: nothing here is precached or loaded by `index.html`.

```
cd tests
npm install                      # jsdom, fake-indexeddb, acorn
node check.mjs ..                # static checks: JS syntax, JSON, duplicate ids, getElementById targets,
                                 # inline handlers, HTML tag balance, FR/EN parity, used keys, SW precache
node s0.test.mjs ..              # S0 regression suite (P0-001 … P0-005), jsdom + fake-indexeddb
node browser.test.mjs ..         # real Chromium (needs `playwright` + Chromium): XSS execution,
                                 # Web Locks two-tab takeover, offline reload via the service worker
```

Each test was run against the code before the fix (must FAIL) and after (must PASS).
`harness.mjs` boots the real `index.html` (CSP meta removed for jsdom only) and exposes
UI drivers (`newProduit`, `vendre`, `acheter`…) that go through the app's own handlers.

## P1 (data layer) suites

```
sh extract-old.sh /tmp/tajer-old                 # historical builds (DB v2, v3, data v5)
node p1-upgrade.test.mjs .. /tmp/tajer-old       # real old builds create data, current build opens it
node p1-faults.test.mjs .. --mode=abort          # every write op with its transaction aborted (quota/disk error)
node p1-faults.test.mjs .. --mode=closed         # every write op after the DB connection was closed (versionchange)
node --max-old-space-size=4096 p1-misc.test.mjs ..   # atomicity, concurrency, ids, corrupt data, migrations, load failure, 100k import
```
