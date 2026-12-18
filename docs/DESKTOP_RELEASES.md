# Windows desktop releases

`npm run desktop:dist` builds the web app, validates the Electron security boundary, and writes an NSIS installer plus `latest.yml` to `release/`. It is a local build command, not permission to publish. Production releases use the version-bound signing policy described below.

Version 0.11.77 explicitly selects an **unsigned** Windows release, continuing the reviewed choice for 0.11.55, 0.11.56 and 0.11.61. No signing certificate is being configured for this release. This accepts the absence of an Authenticode publisher identity; it does not declare the signing debt resolved. GitHub API authorization is not an Authenticode certificate.

The `v0.11.57` tag is retained as a failed publication attempt: the required history secret scan flagged an old synthetic redaction-test JWT. The fixture had no JOSE algorithm and used the literal `SYNTHETIC_SIGNATURE`; it was not an issued credential. The follow-up constructs the fixture at runtime and records only that exact historical finding, without excluding the file, a rule, or a commit range. The history scan passed for `v0.11.58`.

The `v0.11.58` tag is also retained as a failed publication attempt: the coverage runner applied the normal 20-minute batch watchdog to the complete 921-file instrumented batch. The watchdog stopped that process before it could finish; no coverage result was produced. The v0.11.59 follow-up keeps the complete batch and all coverage thresholds, gives that lane a finite 40-minute default, and streams progress while retaining diagnostics. Ordinary and isolated test timeouts stay unchanged.

The complete v0.11.58 Windows results subsequently exposed three additional failure families: different realpath algorithms for signed desktop targets, Git rewriting exact-hash historical policy fixtures to CRLF, and a six-second PPT test-command budget that could expire during the real Windows process-guard cold start. The next v0.11.60 candidate aligns the desktop resolver with the service and saved grants, pins only those fixture bytes to LF, and gives the Windows fixture a finite startup-aware budget. It does not weaken file identity, authorization, delivery assertions, or production deadlines. Existing tags are not moved or reused; v0.11.60 must pass its complete Release workflow independently.

The v0.11.60 Release coverage and Ubuntu full suite passed, but a separate main-branch coverage run exposed a clock-dependent branch-order test. Two forks created in the same millisecond correctly follow the existing session-id tie-breaker, while the test expected creation order. The publication workflow was canceled before packaging or publication; the tag and both outcomes remain intact. v0.11.61 gives the original fixture explicit times and separately verifies equal-time, depth-first ordering without changing production behavior, removing assertions, or adding sleeps. It must pass its own full workflow before publication.

The first v0.11.61 tag targeted `6e99b20dd1bcfe853e7ef58719cea9267fbf2bef`; its Release CI failed during Windows worker startup and no Release was created. After a stage-level reproduction, explicit system PowerShell dependency binding fixed the observed startup delay and prevented ambient module shadowing. Local acceptance completed 1029 files / 9074 tests (9065 passed, 9 skipped, no failures), plus isolated Web/Windows package checks. The user then selected the existing 0.11.61 version rather than another bump. For this explicitly selected, unpublished release only, align its tag with the final validated commit using an exact old-ref lease, keep branch updates fast-forward, and retain the old commit and failed-run evidence. Other historical tags are unchanged. Published Releases remain immutable; a concurrent draft or published Release must be rechecked before changing the tag or publishing.

The `v0.11.55` tag is retained as a failed publication attempt: CI, unsigned packaging, `NotSigned`, checksum and attestation checks completed, but the draft Release API stage failed and no public Release assets were published. Do not move or reuse that tag; the next release uses a separately verified `v0.11.56` commit.

Desktop data lives under Electron's per-user `userData/server-data` directory. Uninstalling the app does not delete that directory. The desktop runtime binds only to `127.0.0.1:5180` by default; set `GUGO_DESKTOP_PORT` to another unused port when required.

## Media sidecars

The Windows installer must contain both `ffmpeg.exe` and `ffprobe.exe`. They are not committed to Git. Before `electron-builder` runs, `npm run desktop:media-sidecars` validates and stages them as `resources/bin/ffmpeg.exe` and `resources/bin/ffprobe.exe`; `electron-builder.yml` then copies them to the installed app's `resources/bin`, which is the location read by `process.resourcesPath` at runtime.

The staging command uses an already staged pair first. Otherwise it reads `GUGO_FFMPEG_PATH` and `GUGO_FFPROBE_PATH`, then searches `PATH`. Both executables must pass their respective `-version` check or packaging stops. A reproducible release should point both variables at the reviewed binaries chosen by the distributor:

```powershell
$env:GUGO_FFMPEG_PATH = 'C:\Tools\ffmpeg\bin\ffmpeg.exe'
$env:GUGO_FFPROBE_PATH = 'C:\Tools\ffmpeg\bin\ffprobe.exe'
npm run build
npm run desktop:package:unsigned
```

The binaries remain ignored build artifacts. Keep the exact upstream version, download URL, checksum, license configuration, and any required source offer/notices with the release record.

## Publish an update

1. Update `package.json`, `package-lock.json`, and the `version` in `scripts/release/policy.json` to the same semantic version. Review and explicitly select `windowsSigning: "signed"` or `"unsigned"` in that committed policy for every version bump.
2. For `signed`, configure the certificate and publisher described below. For `unsigned`, explicitly accept the publisher-identity and migration limitations; missing credentials are never a reason to change modes automatically.
3. Merge the fully verified release commit, including its policy, into `main`.
4. Create the matching tag from the merged `main` history, such as `v0.11.77`, and push it.

The Release workflow reads the checked-out policy and explicitly selects the matching build and verification path. A missing, invalid, or version-mismatched policy fails closed. The current policy binds `version: "0.11.77"` to `windowsSigning: "unsigned"`; a future version must have its own matching policy version. Neither unavailable secrets nor a failed signature check causes an automatic downgrade to unsigned.

Validate the checked-out policy before packaging:

```powershell
node scripts/release/releasePolicy.mjs
```

This read-only preflight also checks `RELEASE_TAG` when set and requires signing inputs when the policy selects `signed`. It does not build, upload, or prove that release artifacts have passed verification.

Both modes retain CI gates and publish the complete five-asset set: installer, block map, `latest.yml`, browser archive, and `SHA256SUMS.txt`. Each asset receives GitHub build provenance. Unsigned does not mean an unverified or partial upload, but those checks do not supply an Authenticode publisher identity.

### Unsigned path for 0.11.77

Use `npm run desktop:package:unsigned` for explicitly unsigned packaging. This path disables executable signing with `signExecutable: false`, while preserving the application icon and version resources. It does not disable resource editing as a shortcut to avoiding signing.

After packaging succeeds, verify the unsigned output from the repository root:

```powershell
powershell -NoProfile -File scripts/release/verify-windows-signing.ps1 -Mode unsigned
```

The verifier defaults to `release/` and reads the expected version from `package.json`. To inspect an isolated packaging output, append `-ReleaseDirectory <isolated-output-directory>`, replacing the placeholder with that existing directory's quoted path. It requires exactly the version-matched installer and checks the packaged `win-unpacked/Gugo.exe` beside it.

Both executables must have Authenticode status `NotSigned`, and the actual parsed `app-update.yml` metadata must not advertise a certificate publisher. An unexpectedly signed binary, an invalid signature, or an unverifiable signature state is not accepted as an unsigned build. Checksums, the complete asset set, provenance, and immutable publication remain required. This mode does not require `WINDOWS_CSC_LINK`, `WINDOWS_CSC_KEY_PASSWORD`, or `WINDOWS_PUBLISHER_NAME`. Merely passing configuration validation is not proof that an installer was built or verified.

### Signed path

For a version whose committed policy selects `signed`, configure `WINDOWS_CSC_LINK` and `WINDOWS_CSC_KEY_PASSWORD` GitHub secrets with a timestamp-capable Windows code-signing certificate, then set the non-secret repository variable `WINDOWS_PUBLISHER_NAME` to that certificate's exact publisher/common name. The workflow uses `desktop:package:signed`, which enables electron-builder's `forceCodeSigning` mode. It requires valid, timestamped Authenticode signatures from the same certificate on both the installer and packaged `Gugo.exe`, pins the signer to `WINDOWS_PUBLISHER_NAME`, and verifies that packaged `app-update.yml` contains the same publisher name used by electron-updater. Missing credentials or any failed verification stops this path; it never falls back to unsigned.

For signed-policy output only, with `WINDOWS_PUBLISHER_NAME` set in the environment, run:

```powershell
powershell -NoProfile -File scripts/release/verify-windows-signing.ps1 -Mode signed
```

The same `-ReleaseDirectory` option supports an isolated output directory. Both signatures must be valid and timestamped, use the same certificate, and have the exact configured publisher/common name. The verifier uses `read-updater-publishers.mjs` and electron-updater's declared YAML parser to read actual publisher values: exactly one publisher must match the verified certificate name. A YAML comment containing that name cannot satisfy the check.

### Publication and independent checks

`npm run desktop:publish` publishes nothing unless it is asked to. With no flag it prints the preflight state and the two ways forward, and exits with an error; `--plan` describes the steps and stops there; only `--yes` publishes, after running the local gates (lint, typecheck, code debt, i18n, dependency manifest, function audit, desktop checks, build, offline capability eval, full test suite) and refusing a dirty tree, an unpushed commit, a tag that does not name HEAD, or a version that disagrees with `scripts/release/policy.json` or `shared/pluginCompatibility.js`. It packages the web bundle and the unsigned installer the way the workflow does, verifies them, writes `SHA256SUMS.txt`, and calls the same REST publisher CI calls with a token from `gh auth token` (never a stored secret). What it cannot reproduce, and says so before uploading: build-provenance attestation, the three-platform gate matrix, and the workflow's concurrency and immutability bookkeeping. A release made this way therefore carries the five assets and no attestation; prefer the tag-driven workflow whenever a tag can carry it. The workflow rejects tags whose commit is not reachable from `origin/main`, and serializes runs for the same tag so tag-push and manual dispatch cannot race while updating draft assets. Publication uses GitHub's REST and Release Upload APIs with the workflow-scoped `GITHUB_TOKEN`; it does not depend on the GitHub CLI or a separately supplied personal access token. The publisher resolves the remote tag to the exact checked-out commit before creating, mutating, and publishing a Release. A new Release is always created as a draft. A resumed draft has only expected conflicting asset names deleted and re-uploaded; any unexpected asset fails closed for manual review. The complete remote asset set, names, and byte sizes are read back from GitHub before the draft is published. Prepublication failures stop this workflow from issuing its final publish request; an uncertain request outcome requires checking the remote state before retrying. The workflow treats published Releases as immutable and refuses to rebuild or overwrite them for the same tag.

Draft discovery performs a complete, bounded scan of the authenticated release listing, including drafts hidden by the public tag lookup. Before every asset deletion/upload and final publication, the publisher rechecks the fixed numeric Release ID and the unique match for the same tag across that listing. It rejects a changed identity, ambiguous matches, a published release, or `immutable: true`. A tag-endpoint 404 alone is not treated as proof that a draft is absent or deleted.

These are preflight checks, not an atomic compare-and-swap across GitHub API calls. Workflow concurrency coordinates same-tag runs of this workflow only; it cannot exclude external manual writers or other publishers. Do not manually edit the tag, draft, or assets, or publish the Release concurrently while this workflow is running.

Each workflow run also publishes GitHub build provenance for the browser archive, installer, block map, updater metadata, and checksum manifest. A downloaded release can be checked independently:

```powershell
$release = Invoke-RestMethod `
  -Uri 'https://api.github.com/repos/lichangjiang932-ship-it/Gugo/releases/latest' `
  -Headers @{ Accept = 'application/vnd.github+json'; 'X-GitHub-Api-Version' = '2022-11-28'; 'User-Agent' = 'Gugo-release-verifier' }
$version = $release.tag_name.TrimStart('v')
$installer = ".\Gugo-Setup-$version-x64.exe"
Get-FileHash -Algorithm SHA256 -LiteralPath $installer
Get-AuthenticodeSignature -LiteralPath $installer | Format-List Status,SignerCertificate
gh attestation verify $installer --repo lichangjiang932-ship-it/Gugo
```

Compare the reported file hash with the matching line in `SHA256SUMS.txt`, and inspect the policy committed at the exact release tag. Expect `NotSigned` for the unsigned policy; a signed policy requires a valid timestamped signature and the expected publisher. Set `$version` explicitly when verifying a release other than the latest one. SHA-256/SHA-512 checksums check file integrity; GitHub attestations help audit build provenance. Neither is Authenticode, supplies an unsigned installer with a Windows publisher identity, or proves that a binary is harmless.

## Installation warnings and updater compatibility

Windows or SmartScreen may show an unknown-publisher or reputation warning for the unsigned installer. Do not disable SmartScreen, Windows protection, or an organization's security controls to suppress it. Review the exact release and independent checks above; if your policy requires signed applications, use an approved alternative or wait for a signed release.

Installed apps remain local-first: they check and download only after the user explicitly chooses that action, and ask again before restarting to install it. After SHA-512 validation and before committing a downloaded installer to the update cache or reporting it ready, the downloader calls the current `NsisUpdater.verifySignature` implementation and honors its configured publisher policy. Signature verification is not globally disabled for unsigned releases or migration.

A client correctly enforcing a signed publisher must reject an unsigned update. Moving such a client to this unsigned release therefore requires an explicit manual installer migration after reviewing the unsigned-release risks and checks; repeatedly retrying automatic updates cannot make the publisher requirement match. Preserve the existing user-data directory and follow local security policy. The updated downloader only protects clients running that code: it cannot retroactively repair a previously distributed updater or establish trust for historical downloads.
