export const CODE_SEARCH_TOOL_SPECS = Object.freeze([
  {
    type: 'function',
    function: {
      name: 'grep_code',
      description: 'Search workspace code via ripgrep (ignores .git/node_modules). Returns [{file, line, col, text, context_before, context_after}].',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Smart-case regex pattern.' },
          path: { type: 'string', description: 'Subpath (default workspace root).' },
          glob: { type: 'string', description: 'Glob filter, e.g. "src/**/*.js".' },
          file_type: { type: 'string', description: 'rg file type, e.g. "ts"/"py".' },
          case_sensitive: { type: 'boolean', default: false },
          word: { type: 'boolean', default: false },
          max_results: { type: 'integer', default: 50, description: 'Max matches (default 50, cap 500).' },
        },
        required: ['pattern'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'find_symbol',
      description: 'Locate definitions. For JS/TS changes, set include_references to trace bound callers, imports, re-exports and affected tests in a directory.',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: 'Identifier name.' },
          include_references: { type: 'boolean', default: false, description: 'Trace JS/TS/JSX/TSX references within path. Check impact.truncated for partial results.' },
          kind: { type: 'string', enum: ['all', 'function', 'class', 'const'], default: 'all' },
          language: { type: 'string', description: 'rg file type.' },
          path: { type: 'string', description: 'Subpath (default workspace root).' },
          max_results: { type: 'integer', default: 20, description: 'Cap 100.' },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_imports',
      description: 'Extract import/require/use statements from the first 80 lines of a workspace file.',
      parameters: {
        type: 'object',
        properties: {
          file: { type: 'string', description: 'Workspace-relative or authorized file path.' },
        },
        required: ['file'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'find_files',
      description: 'Find workspace file paths by glob (ignores .git/node_modules/dist).',
      parameters: {
        type: 'object',
        properties: {
          glob: { type: 'string', description: 'Glob pattern, e.g. "src/**/*.test.js".' },
          path: { type: 'string', description: 'Subpath (default workspace root).' },
          file_type: { type: 'string', description: 'rg file type.' },
          case_sensitive: { type: 'boolean', default: false },
          max_results: { type: 'integer', default: 50, description: 'Cap 500.' },
        },
        required: [],
      },
    },
  },
])
