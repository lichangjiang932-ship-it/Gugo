// Core built-in tool schemas for discovery, file reading/writing, shell, and project checks.
// Assembled into the canonical catalog in toolSchemaCatalog.js; kept in a separate
// module so schema additions do not grow one oversized source file.
export const CORE_TOOL_SPECS = {
  load_skill: {
    type: 'function',
    function: {
      name: 'load_skill',
      description: 'Load one skill ID from the visible skill catalog as trusted instructions.',
      parameters: {
        type: 'object',
        properties: {
          skill_id: { type: 'string', minLength: 1, maxLength: 128 },
        },
        required: ['skill_id'],
        additionalProperties: false,
      },
    },
  },
  search_tools: {
    type: 'function',
    function: {
      name: 'search_tools',
      description: 'Find authorized deferred tools. A capability query lists candidates and loads at most the top schema. Use query "select:<exact_tool_name>" (comma-separated names allowed) to load specific schemas, not to authorize execution.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 500 },
          limit: { type: 'integer', minimum: 1, maximum: 20, default: 8 },
        },
        required: ['query'],
        additionalProperties: false,
      },
    },
  },
  list_directory: {
    type: 'function',
    function: {
      name: 'list_directory',
      description: 'List files and folders inside the workspace or a user-authorized local directory.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          limit: { type: 'integer', minimum: 1, maximum: 500 },
        },
        required: ['path'],
      },
    },
  },
  web_search: {
    type: 'function',
    function: {
      name: 'web_search',
      description: 'Fallback web search API. Returns [{title, url, snippet}].',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          max_results: { type: 'integer', minimum: 1, maximum: 10 },
        },
        required: ['query'],
      },
    },
  },
  fetch_url: {
    type: 'function',
    function: {
      name: 'fetch_url',
      description: 'Fetch an http/https URL and extract main markdown content.',
      parameters: {
        type: 'object',
        properties: { url: { type: 'string' } },
        required: ['url'],
      },
    },
  },
  read_file: {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a UTF-8 file inside the configured workspace.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          offset: { type: 'integer' },
          limit: { type: 'integer' },
        },
        required: ['path'],
      },
    },
  },
  write_file: {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a UTF-8 file inside the workspace. Pass expected_sha256 from read_file when updating an existing file to prevent silent overwrites.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          content: { type: 'string' },
          expected_sha256: { type: 'string', description: 'Optional optimistic-lock sha256 from prior read_file; fails with FS_STALE_VERSION on mismatch.' },
        },
        required: ['path', 'content'],
      },
    },
  },
  edit_file: {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Precise string replacement inside a workspace file. Pass expected_sha256 from read_file to guard against stale edits.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          old_string: { type: 'string' },
          new_string: { type: 'string' },
          replace_all: { type: 'boolean' },
          expected_sha256: { type: 'string', description: 'Optional 64-hex sha256 from the latest read_file. If that scoped read returns version_ref, its exact value may be used here instead; both check the same full digest.' },
        },
        required: ['path', 'old_string', 'new_string'],
      },
    },
  },
  bash_exec: {
    type: 'function',
    function: {
      name: 'bash_exec',
      description: 'Run a shell command inside the configured workspace or a user-authorized local directory. In Windows commands, always wrap every absolute path in double quotes, even when it contains no spaces. When it creates or changes files, list every intended path in expected_outputs so the runtime can verify them.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string' },
          cwd: { type: 'string', description: 'Optional workspace-relative or authorized absolute working directory.' },
          session: { type: 'string', enum: ['new', 'reuse'], default: 'new', description: 'Use reuse to keep cwd, environment variables, and virtual-environment activation across calls for the same user and authorized root.' },
          timeout_ms: { type: 'integer' },
          expected_outputs: { type: 'array', items: { type: 'string' }, description: 'Files this command is expected to create or modify; omit for read-only commands.' },
        },
        required: ['command'],
      },
    },
  },
  git_status: {
    type: 'function',
    function: {
      name: 'git_status',
      description: 'Read git branch and changed files for the workspace or a user-authorized repository.',
      parameters: {
        type: 'object',
        properties: { cwd: { type: 'string', description: 'Optional workspace-relative or authorized absolute repository path.' } },
      },
    },
  },
  git_diff: {
    type: 'function',
    function: {
      name: 'git_diff',
      description: 'Read unified git diff for the workspace or a user-authorized repository.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string' },
          cwd: { type: 'string', description: 'Optional workspace-relative or authorized absolute repository path.' },
        },
      },
    },
  },
  run_project_check: {
    type: 'function',
    function: {
      name: 'run_project_check',
      description: 'Run exactly one allowed project check: lint, test, or build.',
      parameters: {
        type: 'object',
        properties: {
          check: { type: 'string', enum: ['lint', 'test', 'build'] },
          cwd: { type: 'string', description: 'Optional workspace-relative or authorized absolute repository path.' },
        },
        required: ['check'],
      },
    },
  },
}
