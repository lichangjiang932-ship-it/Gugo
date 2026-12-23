// @ts-check
import {
  SHELL_DEFAULT_TIMEOUT_MS,
  SHELL_MAX_ENV_KEYS,
  SHELL_MAX_TIMEOUT_MS,
} from './shellSpecConstants.js'

export const FS_SHELL_TOOL_SPECS = [
  {
    type: 'function',
    function: {
      name: 'list_directory',
      description: 'List entries in workspace or an authorized local directory (max 500).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative or authorized absolute directory path.' },
          limit: { type: 'integer', default: 200, description: 'Max entries (default 200, max 500).' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read-only inspection of UTF-8 text, PDF, or DOCX/PPTX/XLSX (max 5MB; 不写入或修改文件). Office files return formatValidated (formatValidated=true 不证明视觉布局; PPTX 不要用 pdf_info/pdf_text).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Workspace-relative or authorized absolute path.' },
          offset: { type: 'integer', default: 0, description: '0-based start line.' },
          limit: { type: 'integer', default: 0, description: 'Line count (0 = to EOF).' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a UTF-8 file (max 5MB, auto-mkdir). Pass expected_sha256 from read_file to guard overwrites.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string', description: 'Full UTF-8 file content.' },
          expected_sha256: { type: 'string', description: 'Optional 64-hex sha256 lock from read_file; fails with FS_STALE_VERSION on mismatch.' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Exact string replace in a file (must be unique unless replace_all:true). Pass expected_sha256 to prevent stale edits.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          old_string: { type: 'string', description: 'Exact target text including whitespace.' },
          new_string: { type: 'string', description: 'Replacement text.' },
          replace_all: { type: 'boolean', default: false, description: 'Replace all matches (default false).' },
          expected_sha256: {
            type: 'string',
            description: 'Optional. Copy the full 64-hex sha256 unchanged or use the exact version_ref from the latest read. Do not reuse a version_ref after editing that file: reread it or use the new full sha256 from the edit result.',
          },
        },
        required: ['path', 'old_string', 'new_string'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'bash_exec',
      description: 'Run a shell command in workspace/authorized dir (Windows cmd.exe / Unix /bin/sh). Wrap every absolute path in double quotes on Windows; write long Python scripts with write_file first. 仅当本次命令创建或修改文件时声明 expected_outputs；只读验证也应省略或传 []，不得 touch 或修改内容来制造验证成功。Timeout default 10m (max 6h). Sensitive env blocked unless named in env_keys (high-risk approval; Gugo creds forbidden).',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'Shell command string.' },
          cwd: { type: 'string', description: 'Workspace-relative or authorized absolute dir.' },
          session: { type: 'string', enum: ['new', 'reuse'], default: 'new', description: 'new (isolated) or reuse (keep cwd/env/venv).' },
          timeout_ms: { type: 'integer', default: SHELL_DEFAULT_TIMEOUT_MS, minimum: 1000, maximum: SHELL_MAX_TIMEOUT_MS, description: 'Timeout ms (default 600000, max 21600000).' },
          expected_outputs: { type: 'array', default: [], items: { type: 'string' }, description: 'Created/modified paths only; omit or [] for read-only checks (不要列入被检查但未改变的输入文件).' },
          env_keys: { type: 'array', maxItems: SHELL_MAX_ENV_KEYS, uniqueItems: true, items: { type: 'string', pattern: '^[A-Za-z_][A-Za-z0-9_]*$' }, description: 'Host env var names to inject after high-risk approval (values redacted; Gugo creds forbidden).' },
        },
        required: ['command'],
      },
    },
  },
]
