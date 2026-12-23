# Windows media tools for the December 23 verification

The first run at `0f9a4ca` passed 15 gates. All 11 failures in the full suite came from
`tests/mediaTools.test.js`. The bundled FFmpeg executable in this installation
returned "Permission denied" even when writing a simple MP4. An identical executable
in another checkout succeeded. The underlying Windows restriction remains undetermined.

The recorded run used the system FFmpeg and FFprobe 8.1.1-full_build-www.gyan.dev
through process environment variables. The media suite passed 20/20 with these settings
before the full rerun. The default bundled executable still has the local write issue.

| Executable | SHA-256 |
| --- | --- |
| ffmpeg.exe | `09948D4CDD0650DA6FF5A87577469F2A218DC2615AE379F8F734D24C49DE0F73` |
| ffprobe.exe | `A6618E99BB58869DED3C6F37B53AA1A8D701C3591DBB7B5B317D47369C112BE2` |

To reproduce from a clean checkout of the recorded code commit, use Node 22.20.0
and the binaries above on PATH in a fresh PowerShell session.

```powershell
$env:GUGO_FFMPEG_PATH = (Get-Command ffmpeg.exe -CommandType Application | Select-Object -First 1).Source
$env:GUGO_FFPROBE_PATH = (Get-Command ffprobe.exe -CommandType Application | Select-Object -First 1).Source
$env:TEST_CONCURRENCY = '1'
$env:TEST_ISOLATED_CONCURRENCY = '1'
$env:TEST_BATCH_SIZE = '50'
npm.cmd run verify:receipt -- --out-dir docs/review-evidence/remediation-2026-12-23
```
