# Production receipt-preview gate

This gate exercises the **built web application**, its real production Node server,
and synthetic verified local file receipts. HTTP 200 and healthy startup are not
enough: it validates the exact bytes and visible content of a two-page PDF,
DOCX, and a formula-bearing XLSX. The browser must render distinct PDF colored
markers and text pixels at normal/narrow pane widths. Missing compiled assets
must be 404 and module workers must have executable JavaScript MIME (with
nosniff). Unexpected external requests and runtime errors fail the run.

## Run

1. Build the exact checkout: npm run build (do not reuse an old dist).
2. Provide an already-installed Playwright module and its Chromium/Edge; this
   gate does not install dependencies or download a browser.
3. Run node scripts/verify-production-receipts.mjs.

The environment variables GUGO_VERIFY_PLAYWRIGHT_MODULE (optional locally
resolvable package/module path, default playwright) and GUGO_VERIFY_BROWSER_PATH
(optional absolute Chromium/Edge binary; default Playwright's installed browser)
can select an existing installation. For example, on Windows PowerShell:

    $env:GUGO_VERIFY_PLAYWRIGHT_MODULE = 'C:\path\to\playwright'
    $env:GUGO_VERIFY_BROWSER_PATH = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe'
    node scripts/verify-production-receipts.mjs

An unavailable browser/module is a failure, not a skipped success. The final
REPORT line identifies its temporary report.json and PNG evidence. A nonzero
exit means do not treat the verified receipts as ready. The report records the
source commit, whether tracked sources are dirty, and the actual dist index
digest: this evidence describes the tested build, not unrelated source changes.

Safety: the probe reserves a free loopback port (never the normal 5175), uses
an isolated child environment from the existing file-delivery verification
factory, fresh temporary user home/workspace/storage and synthetic receipts only.
A process-local host verification policy denies all tool dispatch and model
requests. The browser uses a clean context, permits only the test origin, and
does not use the user's browser profile. The test server is stopped and its
exit verified. Do not repoint it at an existing session or user storage.

This is intentionally an opt-in production web gate pending CI provisioning of
Playwright/Chromium. It does not test the packaged Electron executable or
prove native Office fidelity. Retain the existing package startup checks, and
run this production gate plus actual packaged Electron reader checks before
claiming packaged visual behavior.
