// @ts-check
export const APPLY_PATCH_TOOL_SPECS = [
  {
    type: 'function',
    function: {
      name: 'apply_patch',
      description: 'Atomic multi-file patch (Add/Update/Delete File; auto-rollback on error). Format:\n*** Begin Patch\n*** Update File: path/file.js\n@@\n ctx\n-old\n+new\n*** End Patch',
      parameters: {
        type: 'object',
        properties: {
          patch: { type: 'string', description: 'Codex patch text.' },
          dry_run: { type: 'boolean', description: 'Preview diff without writing (default false).' },
        },
        required: ['patch'],
      },
    },
  },
]
