# Gugo VS Code Extension

Local-first VS Code sidebar and editor actions powered by your running Gugo runtime (`http://127.0.0.1:5173`).

## Features

- **Activity Bar Chat Sidebar** (`gugo.chatView`, shortcut `Ctrl+Alt+G` / `Cmd+Alt+G`) streaming directly over Gugo's canonical Turn HTTP + SSE protocol (`/api/turns/run`, `/api/turns/stream`, `/api/turns/:id/cancel`).
- **Editor Context Actions** (right-click menu & Command Palette):
  - `Gugo: Explain Selection` (read-only analysis with file path + line range)
  - `Gugo: Fix Selection` (`Ctrl+Alt+F` / `Cmd+Alt+F`, sends workspace path + exact selection for verified repair)
  - `Gugo: Review Active File` (read-only bug & security review)
  - `Gugo: Cancel Active Turn`
  - `Gugo: Open Web Workspace`
- **Security Boundaries**:
  - Strict nonce-based Webview Content Security Policy (`default-src 'none'`).
  - Rejects non-HTTP(S) URLs and embedded URL credentials.
  - Optional Bearer token (`gugo.accessToken`) stays in the extension host and is never exposed to Webview scripts.

## Local Development

1. Start Gugo locally from the repository root (`npm run local` or `node server/start.js`).
2. Open `extensions/gugo-vscode/` in VS Code and press **F5** to launch an Extension Development Host.
3. Configure `gugo.serverUrl` (default `http://127.0.0.1:5173`) and optional `gugo.accessToken` in VS Code Settings.
