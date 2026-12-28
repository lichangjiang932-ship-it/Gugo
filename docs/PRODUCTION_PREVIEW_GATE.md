# Production receipt-preview gate

This gate exercises the **built web application**, its real production Node server,
and synthetic verified local file receipts. HTTP 200 and healthy startup are not
enough: it validates the exact bytes and visible content of the files, and
checks an actual synthetic tool receipt in the transcript.

Nine independently reported checks include:

- Compiled PDF worker has executable JavaScript MIME and nosniff; missing
  assets return 404 rather than an HTML SPA fallback.
- Anonymous and invalid credentials are denied; an authenticated receipt
  rejects wrong-turn and missing-file IDs. Browser previews use authenticated
  requests and exact fixture bytes. PDF requires header auth without a query
  credential; the existing same-origin Office download transport is preserved.
- A successful synthetic two-item checklist is readable in the conversation,
  with no duplicate task button or floating checklist in the header.
- The unlinked retained synthetic worknote file chip is folded by default,
  preserved by its actual receipt, and becomes reachable on explicit expansion.
- A portrait two-page PDF opens in fit-width with actual colored marker/text
  pixels. Real mouse-wheel input on the vertical viewport must expose the
  other page and update the page-number input; explicit page jump and next
  controls still work. Narrow viewport containment and manual zoom/fit
  restoration are verified. The new-tab plus is measured immediately after the
  fitting final file tab, and the PDF has no separate duplicate context toolbar.
  Capture verifies intersection with the scroll
  viewport before taking a whole-window screenshot; screenshots do not scroll
  the element into view for the test.
- A separate 60-page PDF with varied page sizes jumps to distant pages.
  At 200% zoom a very wide landscape page is scrolled horizontally, then
  a much narrower portrait page must remain visible on navigation; farther
  pages must recover the local horizontal scroll extent.
  DOM mutation sampling checks at most eight retained page canvases and eleven
  mounted placeholders, with no more than 24 Mi backing-store pixels in total.
  Distant page markers are painted and visible, not just page-number metadata.
  Switching to the earlier PDF tab and back must preserve page, zoom and
  vertical reading position across the actual reader tab lifecycle.
  At 50% zoom, at least three simultaneously visible page slots must all have
  painted markers, rather than blank placeholders. This is observed DOM allocation,
  not a system-wide browser memory measurement.
- DOCX original package and visible section marker; workbook original bytes,
  exact marker and computed cell value.
- Zero external requests and page runtime errors.

The resulting report and PNGs are from the built application, not Vite's
development server or a mocked browser.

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

Frozen receipt v3 runs this gate after the production build. The release
workflow provisions Playwright and Chromium outside the checkout. For local
receipt generation, use the Node major in `.nvmrc` with matching native
dependencies and set the browser variables above before `npm run verify:receipt`.
The receipt records all nine observations, the browser version, the clean
source commit and the SHA-256 of the built index. Packaged Electron startup
and reader behavior require separate checks.
