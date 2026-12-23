// @ts-check
import { PROJECT_CHECK_NAME_PATTERN } from '../../shared/projectCheckNames.js'

export const GIT_TOOL_SPECS = [
  {
    type: 'function',
    function: {
      name: 'git_write',
      description: 'Perform one structured Git mutation: commit selected files, create a branch, checkout an existing clean branch, fast-forward-only pull, or non-force push. Requires Git mutation permission and per-call approval.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['commit', 'branch', 'create_branch', 'checkout', 'pull', 'push'] },
          branch: { type: 'string', description: 'Required for branch/create_branch/checkout; optional current-branch assertion for pull.' },
          message: { type: 'string', minLength: 3, maxLength: 200, description: 'Required for commit.' },
          files: {
            type: 'array',
            minItems: 1,
            items: { type: 'string', description: 'Explicit repository-relative changed path for commit.' },
          },
          cwd: { type: 'string', description: 'Workspace-relative or authorized absolute repository path.' },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'git_status',
      description: 'Read git branch and changed files (read-only).',
      parameters: {
        type: 'object',
        properties: { cwd: { type: 'string', description: 'Optional repo path.' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'git_diff',
      description: 'Read unified git diff for workspace or one file (read-only).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Optional repo-relative path.' },
          staged: { type: 'boolean', description: 'Read staged diff when true.' },
          cwd: { type: 'string', description: 'Optional repo path.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_project_check',
      description: 'Run one allowed project check script (e.g. lint, test, build).',
      parameters: {
        type: 'object',
        properties: {
          check: { type: 'string', pattern: PROJECT_CHECK_NAME_PATTERN, description: 'Package script name, e.g. test, lint, typecheck.' },
          cwd: { type: 'string', description: 'Optional repo path.' },
        },
        required: ['check'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'git_commit',
      description: 'Commit only explicitly selected changed files. Requires WORKSPACE_GIT_MUTATION_ENABLED=1 and interactive approval.',
      parameters: {
        type: 'object',
        properties: {
          message: { type: 'string', minLength: 3, maxLength: 200 },
          files: {
            type: 'array',
            minItems: 1,
            items: { type: 'string', description: 'Repository-relative changed file path.' },
          },
          cwd: { type: 'string', description: 'Optional workspace-relative or authorized absolute repository path.' },
        },
        required: ['message', 'files'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'git_push',
      description: 'Push the current branch to origin without force. Requires WORKSPACE_GIT_MUTATION_ENABLED=1 and interactive approval.',
      parameters: {
        type: 'object',
        properties: {
          cwd: { type: 'string', description: 'Optional workspace-relative or authorized absolute repository path.' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'git_rollback',
      description: 'Safely roll back a failed committed change by reverting the current HEAD into a new commit. Never resets history or overwrites a dirty working tree.',
      parameters: {
        type: 'object',
        properties: {
          commit: { type: 'string', description: 'Expected current HEAD commit hash returned by git_commit.' },
          cwd: { type: 'string', description: 'Optional workspace-relative or authorized absolute repository path.' },
        },
        required: ['commit'],
      },
    },
  },
]
