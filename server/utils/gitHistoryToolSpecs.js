// @ts-check
export const DEFAULT_LOG_LIMIT = 20
export const MAX_LOG_LIMIT = 100
export const MAX_BLAME_LINES = 200
export const DEFAULT_BLAME_LINES = 40

export const GIT_HISTORY_TOOL_SPECS = [
  {
    type: 'function',
    function: {
      name: 'git_log',
      description: 'Read recent commit history (hash, date, author, subject) for the repository or one path. Read-only. Use it to see what changed before reviewing or editing code.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Optional repository-relative file or directory to limit history to.' },
          limit: { type: 'integer', minimum: 1, maximum: MAX_LOG_LIMIT, description: `Maximum commits to return (default ${DEFAULT_LOG_LIMIT}).` },
          since: { type: 'string', description: 'Optional lower bound: yyyy-mm-dd or yyyy-mm-ddTHH:mm.' },
          cwd: { type: 'string', description: 'Optional workspace-relative or authorized absolute repository path.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'git_blame',
      description: 'Read which commit and author last touched each line of a file, over a bounded line range. Read-only. Use it to explain why a line looks the way it does.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Repository-relative file to blame. Required.' },
          start_line: { type: 'integer', minimum: 1, description: 'First line to blame (default 1).' },
          line_count: { type: 'integer', minimum: 1, maximum: MAX_BLAME_LINES, description: `How many lines to blame (default ${DEFAULT_BLAME_LINES}, maximum ${MAX_BLAME_LINES}).` },
          cwd: { type: 'string', description: 'Optional workspace-relative or authorized absolute repository path.' },
        },
        required: ['path'],
      },
    },
  },
]
