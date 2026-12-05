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
    header { padding: 8px 10px; border-bottom: 1px solid var(--vscode-panel-border); display: flex; justify-content: space-between; align-items: center; gap: 6px; font-size: 12px; flex-wrap: wrap; }
    .badge { opacity: 0.85; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 150px; }
    .header-actions { display: flex; gap: 4px; }
    #context-chips { padding: 6px 10px 0; display: flex; flex-wrap: wrap; gap: 4px; }
    #context-chips:empty { display: none; }
    .chip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 6px; border-radius: 10px; font-size: 11px; background: var(--vscode-badge-background); color: var(--vscode-badge-foreground); }
    .chip button { padding: 0 3px; background: transparent; color: inherit; font-size: 11px; }
    #approvals { padding: 6px 10px 0; display: flex; flex-direction: column; gap: 6px; }
    #approvals:empty { display: none; }
    .approval-card { padding: 8px 10px; border-radius: 6px; border: 1px solid var(--vscode-inputValidation-warningBorder, var(--vscode-panel-border)); background: var(--vscode-editor-background); font-size: 12px; display: flex; flex-direction: column; gap: 6px; }
    .approval-actions { display: flex; gap: 6px; flex-wrap: wrap; }
    #messages { flex: 1; overflow-y: auto; padding: 10px; display: flex; flex-direction: column; gap: 8px; }
    .msg { padding: 8px 10px; border-radius: 6px; white-space: pre-wrap; word-break: break-word; font-size: 13px; line-height: 1.45; }
    .msg.user { background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, transparent); }
    .msg.assistant { background: var(--vscode-editor-background); border: 1px solid var(--vscode-panel-border); }
    .msg.status { font-size: 11px; opacity: 0.85; padding: 4px 8px; }
    .diff-row { display: flex; justify-content: space-between; align-items: center; gap: 6px; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--vscode-panel-border); background: var(--vscode-editor-background); font-size: 12px; }
    form { padding: 8px 10px; border-top: 1px solid var(--vscode-panel-border); display: flex; flex-direction: column; gap: 6px; }
    textarea { width: 100%; box-sizing: border-box; resize: vertical; min-height: 60px; padding: 6px 8px; color: var(--vscode-input-foreground); background: var(--vscode-input-background); border: 1px solid var(--vscode-input-border, var(--vscode-panel-border)); border-radius: 4px; font-family: inherit; }
    .footer-row { display: flex; justify-content: space-between; align-items: center; gap: 6px; flex-wrap: wrap; }
    .diag-toggle { font-size: 11px; display: inline-flex; align-items: center; gap: 4px; cursor: pointer; }
    .actions { display: flex; gap: 6px; justify-content: flex-end; }
    button { padding: 4px 8px; border: none; border-radius: 4px; cursor: pointer; background: var(--vscode-button-background); color: var(--vscode-button-foreground); font-size: 12px; }
    button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
  </style>
</head>
<body>
  <header>
    <span class="badge" id="server-label">Gugo · ${safeServer}</span>
    <div class="header-actions">
      <button type="button" class="secondary" id="pick-files-btn">+ Files</button>
      <button type="button" class="secondary" id="fix-diag-btn">Fix Problems</button>
      <button type="button" class="secondary" id="open-web">Web UI</button>
    </div>
  </header>
  <section id="context-chips" aria-label="Attached files"></section>
  <section id="approvals" aria-label="Pending approvals"></section>
  <main id="messages" aria-live="polite"></main>
  <form id="prompt-form">
    <textarea id="prompt-input" placeholder="Ask Gugo about your workspace..."></textarea>
    <div class="footer-row">
      <label class="diag-toggle"><input type="checkbox" id="diag-checkbox" /> Attach Problems</label>
      <div class="actions">
        <button type="button" class="secondary" id="cancel-btn" hidden>Stop</button>
        <button type="submit" id="send-btn">Send</button>
      </div>
    </div>
  </form>
  <script nonce="${safeNonce}">
    const vscode = acquireVsCodeApi();
    const messagesEl = document.getElementById('messages');
    const chipsEl = document.getElementById('context-chips');
    const approvalsEl = document.getElementById('approvals');
    const form = document.getElementById('prompt-form');
    const input = document.getElementById('prompt-input');
    const diagCheckbox = document.getElementById('diag-checkbox');
    const cancelBtn = document.getElementById('cancel-btn');
    let activeAssistantEl = null;

    function appendMessage(role, text) {
      const el = document.createElement('div');
      el.className = 'msg ' + role;
      el.textContent = text;
      messagesEl.appendChild(el);
      messagesEl.scrollTop = messagesEl.scrollHeight;
      return el;
    }

    function renderChips(files) {
      chipsEl.innerHTML = '';
      for (const file of Array.isArray(files) ? files : []) {
        const chip = document.createElement('span');
        chip.className = 'chip';
        chip.title = file.filePath || '';
        const label = document.createElement('span');
        label.textContent = file.label || file.filePath || 'file';
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.textContent = '×';
        remove.addEventListener('click', () => vscode.postMessage({ type: 'removeContextFile', filePath: file.filePath }));
        chip.append(label, remove);
        chipsEl.appendChild(chip);
      }
    }

    function addApprovalCard(approval) {
      const existing = approvalsEl.querySelector('[data-approval-id="' + CSS.escape(approval.approvalId) + '"]');
      if (existing) existing.remove();
      const card = document.createElement('div');
      card.className = 'approval-card';
      card.dataset.approvalId = approval.approvalId;
      const title = document.createElement('strong');
      title.textContent = 'Approval Required · ' + (approval.toolName || 'tool');
      const summary = document.createElement('div');
      summary.textContent = approval.summary || '';
      const actions = document.createElement('div');
      actions.className = 'approval-actions';
      const approveBtn = document.createElement('button');
      approveBtn.type = 'button';
      approveBtn.textContent = 'Approve';
      approveBtn.addEventListener('click', () => vscode.postMessage({ type: 'decideApproval', approvalId: approval.approvalId, decision: 'approve' }));
      const denyBtn = document.createElement('button');
      denyBtn.type = 'button';
      denyBtn.className = 'secondary';
      denyBtn.textContent = 'Deny';
      denyBtn.addEventListener('click', () => vscode.postMessage({ type: 'decideApproval', approvalId: approval.approvalId, decision: 'deny' }));
      actions.append(approveBtn, denyBtn);
      if (approval.diffId) {
        const diffBtn = document.createElement('button');
        diffBtn.type = 'button';
        diffBtn.className = 'secondary';
        diffBtn.textContent = 'View Diff';
        diffBtn.addEventListener('click', () => vscode.postMessage({ type: 'openDiff', diffId: approval.diffId }));
        actions.appendChild(diffBtn);
      }
      card.append(title, summary, actions);
      approvalsEl.appendChild(card);
    }

    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const text = input.value.trim();
      if (!text) return;
      input.value = '';
      vscode.postMessage({ type: 'sendPrompt', content: text, includeDiagnostics: diagCheckbox.checked });
    });

    cancelBtn.addEventListener('click', () => vscode.postMessage({ type: 'cancelTurn' }));
    document.getElementById('open-web').addEventListener('click', () => vscode.postMessage({ type: 'openWebWorkspace' }));
    document.getElementById('pick-files-btn').addEventListener('click', () => vscode.postMessage({ type: 'pickContextFiles' }));
    document.getElementById('fix-diag-btn').addEventListener('click', () => vscode.postMessage({ type: 'fixDiagnostics' }));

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
      } else if (msg.type === 'contextFilesUpdated') {
        renderChips(msg.files);
      } else if (msg.type === 'approvalRequired' && msg.approval) {
        addApprovalCard(msg.approval);
      } else if (msg.type === 'approvalResolved' && msg.approvalId) {
        const card = approvalsEl.querySelector('[data-approval-id="' + CSS.escape(msg.approvalId) + '"]');
        if (card) card.remove();
        appendMessage('status', 'Approval ' + msg.approvalId + ': ' + (msg.decision || 'resolved'));
      } else if (msg.type === 'fileEdited' && msg.diffId) {
        const row = document.createElement('div');
        row.className = 'diff-row';
        const label = document.createElement('span');
        label.textContent = msg.filePath || msg.title || 'Edited file';
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'secondary';
        btn.textContent = 'View Diff';
        btn.addEventListener('click', () => vscode.postMessage({ type: 'openDiff', diffId: msg.diffId }));
        row.append(label, btn);
        messagesEl.appendChild(row);
        messagesEl.scrollTop = messagesEl.scrollHeight;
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
