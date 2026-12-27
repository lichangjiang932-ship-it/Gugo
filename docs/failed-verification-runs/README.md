# Failed frozen verification runs

These immutable bundles are unsuccessful, historical diagnostic records, not acceptance receipts. They retain the original manifests and failure status. The accepted release receipt inventory is under docs/review-evidence; failed attempts must not be indexed there.

- First run: 12015 passed, 4 failed (inherited regressions/test drift).
- Second run: 12020 passed, 1 failed (accepted-receipt inventory correctly rejected the first failed run).
- Neither run authorizes release; a new complete frozen verification is required.
