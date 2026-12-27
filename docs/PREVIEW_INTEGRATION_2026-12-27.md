# File preview integration — 2026-12-27

## Baselines and decision

- Main `816ee193` and its 19 pre-existing dirty paths were captured in local snapshot `9c0726d`.
- Review `558cb98` and its 34 pre-existing dirty paths were captured in local snapshot `c297a8e`.
- Main is the integration base. The review branch was not a drop-in replacement: its newer table renderer is better, while main has later tool/runtime, permission, file-workbench and static-asset fixes.

## Actual isolated Edge comparison

The same synthetic workbook had 110 rows, formula `SUM(B2:C2)` = 40, merged A3:D3, hidden row 5 and column G, frozen first row/column, and a second sheet. Main displayed the formula and merge but did not honor the hidden row/column or freeze and provided no column resize handles. Review correctly honored those features; its A1 remained at the same vertical position while scrolling. The main neutral browser comparison passed 6/6 groups; review passed 5/6, with an absent asset returning SPA HTTP 200 instead of 404. Both displayed actual PDF, DOCX, and workbook content and passed receipt authorization checks. This is deterministic UI verification, not a model benchmark.

## Selective integration scope

- Adopt review Excel/CSV authored sheet layout, frozen panes, hide/active-sheet semantics, columns resizing, viewport and scroll retention, plus focused fixes/tests.
- Adopt bounded preview byte reading, source code highlighting/line numbers, improved image resource lifecycle, and PDF text/rotation capabilities, preserving main authenticated file routing, archive expansion limits, no remote Markdown-image request for workspace files, supported extensions, PDF worker MIME/cache fix, and workbench tabs, recent/search launcher and folded intermediate links.
- Keep main's existing scope-safe HTML file-preview execution. Adopt applicable HTML file display size/UX improvements only. Review commit `46c173a` also proposed new interactive browser-tool authority and loopback navigation; that distinct runtime capability needs further isolation and end-to-end testing, and is intentionally not enabled by this file-display merge. Preserve original branch/snapshot history for future work. The historical review evidence commit describes its own build, not this integration.
- Fix stale workspace tree/search lists on completed verified project output, with explicit manual refresh and cancellation. No delivery path is changed solely based on a stale file list. Real recent web and desktop final-file receipts were inside their selected workspace, with originals on disk; managed artifact copies are not separate user deliverables.

## Verification

Verification is completed against the integrated candidate before promotion; do not infer model quality or a live provider outcome from isolated tests.

A separate reproduced storage-location issue involved a previously verified generated workbook whose original project file was no longer present, while the byte-identical managed recovery copy remained. Native Open/Reveal formerly exposed the managed store as though it were the original. The integrated behavior refuses that silent substitution and offers an explicit cached download, while keeping existing originals and read-only recovery previews available. A single user-authorized missing-file restoration was made without overwriting an existing file or changing database receipts. The cause of the original disappearance is not established.

### Integrated UI verification

The isolated candidate passed nine real Edge acceptance groups: absent asset / worker MIME, receipt authorization, actual workbook, continuous PDF, PDF selectable text and rotation, DOCX, two native PPTX slides, sandboxed HTML, and zero external requests or page errors. Worker exit 0. The workbook showed D2 = 40 and cross-sheet E2 = 45, hid the authored row/column/sheet, maintained the frozen A1 position while scrolling, resized column A from 146 px to 186 px by pointer drag, and restored both scroll axes after a sheet switch. PDF selected and copied the exact fixture text, rotated the viewport, and kept the text layer available. The tested frontend dist index SHA-256 was `cf6ca972bc56c3954559e70b5e06d9d5e9435358aceb769f6264ccd2ab8f6454`. Focused workbook (12), PDF (15), core (48), HTML (4), tree (3), and missing-original actions (16) test invocations passed; offline evaluation passed 82/82 before the subsequent delivery-root hardening.

### Delivery root hardening

For a host-selected project, the persisted canonical workspace scope now survives turn start, scheduling, resume and selected job execution. The model's `output_directory` is a hint, not authority: outside-project, traversal and managed-cache hints fall back to the authorized selected project; canonical authorized nested directories remain supported. Explicit user destination directives still take precedence and are reauthorized. CLI and configured-default behavior is preserved. Delivery directory ancestry is checked before creation and after canonicalization; required project delivery cannot report managed-only success. Isolated tests exercised actual generated XLSX bytes, broad-grant and cache overrides, nested project output, explicit authorized and unauthorized output, resume and job binding, and pre-existing generated-artifact revisions/planning recovery (69/69 across six files).
