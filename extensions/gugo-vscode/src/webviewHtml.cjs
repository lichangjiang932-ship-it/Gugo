'use strict'

const crypto = require('node:crypto')

function escapeHtml(value) {
  return String(value || '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function buildWebviewHtml({ serverUrl = 'http://127.0.0.1:5173', nonce = crypto.randomBytes(16).toString('hex') } = {}) {
  const safeNonce = escapeHtml(nonce)
  const safeServer = escapeHtml(serverUrl)
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${safeNonce}'; script-src 'nonce-${safeNonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Gugo Agent</title>
  <style nonce="${safeNonce}">
    body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-sideBar-background); margin: 0; display: flex; flex-direction: column; height: 100vh; }
    header { padding: 8px 10px; border-bottom: 1px solid var(--vscode-panel-border); display: flex; justify-content: space-between; align-items: center; gap: 6px; font-size: 12px; }
    .badge { opacity: 0.8; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    #messages { flex: 1; overflow-y: auto; padding: 10px; display: flex; flex-direction: column; gap: 8px; }
    .msg { padding: 8px 10px; border-radius: 6px; white-space: pre-wrap; word-break: break-word; font-size: 13px; line-height: 1.45; }
    .msg.user { background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); }
    .msg.assistant { background: var(--vscode-editor-background); border: 1px solid var(--vscode-panel-border); }
    .msg.status { font-size: 11px; opacity: 0.85; padding: 4px 8px; }
    form { padding: 8px 10px; border-top: 1px solid var(--vscode-panel-border); display: flex; flex-direction: column; gap: 6px; }
    textarea { width: 100%; box-sizing: border-box; resize: vertical; min-height: 60px; padding: 6px 8px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, #555); border-radius: 4px; font-family: inherit; }
    .actions { display: flex; gap: 6px; justify-content: flex-end; }
    button { padding: 5px 10px; border: none; border-radius: 4px; cursor: pointer; background: var(--vscode-button-background); color: var(--vscode-button-foreground); }
    button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  </style>
</head>
<body>
  <header>
    <span class="badge" id="server-label">Gugo · ${safeServer}</span>
    <button type="button" class="secondary" id="open-web">Web UI</button>
  </header>
  <main id="messages" aria-live="polite"></main>
  <form id="prompt-form">
    <textarea id="prompt-input" placeholder="Ask Gugo about your workspace..."></textarea>
    <div class="actions">
      <button type="button" class="secondary" id="cancel-btn" hidden>Stop</button>
      <button type="submit" id="send-btn">Send</button>
    </div>
  </form>
  <script nonce="${safeNonce}">
    const vscode = acquireVsCodeApi();
    const messagesEl = document.getElementById('messages');
    const form = document.getElementById('prompt-form');
    const input = document.getElementById('prompt-input');
    const cancelBtn = document.getElementById('cancel-btn');
    const openWebBtn = document.getElementById('open-web');
    let activeAssistantEl = null;

    function appendMessage(role, text) {
      const el = document.createElement('div');
      el.className = 'msg ' + role;
      el.textContent = text;
      messagesEl.appendChild(el);
      messagesEl.scrollTop = messagesEl.scrollHeight;
      return el;
    }

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      vscode.postMessage({ type: 'sendPrompt', content: text });
    });

    cancelBtn.addEventListener('click', () => {
      vscode.postMessage({ type: 'cancelTurn' });
    });

    openWebBtn.addEventListener('click', () => {
      vscode.postMessage({ type: 'openWebWorkspace' });
    });

    window.addEventListener('message', (event) => {
      const msg = event.data || {};
      if (msg.type === 'userMessage') {
        activeAssistantEl = null;
        appendMessage('user', msg.text || '');
        cancelBtn.hidden = false;
      } else if (msg.type === 'assistantDelta') {
        if (!activeAssistantEl) activeAssistantEl = appendMessage('assistant', '');
        activeAssistantEl.textContent += String(msg.delta || '');
        messagesEl.scrollTop = messagesEl.scrollHeight;
      } else if (msg.type === 'status') {
        appendMessage('status', msg.text || '');
      } else if (msg.type === 'turnFinished') {
        cancelBtn.hidden = true;
        if (msg.error) appendMessage('status', 'Error: ' + msg.error);
        activeAssistantEl = null;
      }
    });
  </script>
</body>
</html>`
}

module.exports = {
  buildWebviewHtml,
  escapeHtml,
}
