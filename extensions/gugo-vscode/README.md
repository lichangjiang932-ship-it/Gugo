# Gugo Agent for VS Code

Local-first AI engineering sidebar and editor commands backed by your running Gugo server (`/api/turns/*` + `/api/approvals/*`).

## Features

- **Sidebar Chat (`Gugo: Open Agent Sidebar`, `Ctrl+Alt+G` / `Cmd+Alt+G`)**: Live SSE streaming against your local or self-hosted Gugo server with strict CSP nonce isolation and zero third-party runtime dependencies.
- **Native Inline Side-by-Side Diff (`Gugo: View Last Agent Diff`)**: Registers a `gugo-diff:` `TextDocumentContentProvider` and opens native `vscode.diff` comparisons for both pending approval edits and completed file edits directly from the sidebar.
- **Live Workspace Diagnostics Bridge (`Gugo: Fix Workspace Diagnostics`)**: Collects live VS Code `Problems` (`vscode.languages.getDiagnostics()`) sorted by active editor and severity, and lets you fix them in one command or attach them to any chat prompt.
- **Interactive Multi-File Context Picker (`Gugo: Pick Multi-File Context`)**: Pick multiple workspace files via VS Code QuickPick, view/remove them as chips in the sidebar, and send bounded snapshots with your next turn.
- **In-Sidebar Interactive Approvals**: Surfaces `approval.required` events inline with **Approve**, **Deny**, and **View Diff** actions wired directly to `POST /api/approvals/:id/decide`.
- **Editor Selection Commands**: `Explain Selection`, `Fix Selection` (`Ctrl+Alt+F` / `Cmd+Alt+F`), `Review Active File`, and `Cancel Active Turn`.

## Configuration

- `gugo.serverUrl` (default: `http://127.0.0.1:5173`)
- `gugo.accessToken` (optional Bearer token for authenticated / multi-user servers)
- `gugo.includeWorkspacePath` (default: `true`)
