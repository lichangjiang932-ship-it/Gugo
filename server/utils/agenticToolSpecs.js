// @ts-check
export const VALID_CONFIDENCE = ['low', 'medium', 'high']
export const VALID_BLOCKER_KINDS = ['missing_info', 'ambiguous_intent', 'permission', 'risk_decision', 'other']
export const VALID_DIRECTORY_ACCESS_MODES = ['read_only', 'read_write']


/**
 * 给现有 toolsLoop 用的便捷判定:如果工具返回带 paused=true,
 * caller 应当 break 出循环并把 result.clarification 推给前端/用户.
 * @param {unknown} toolResult
 */
export function isLoopPauseResult(toolResult) {
  return !!(toolResult && typeof toolResult === 'object' && 'paused' in toolResult
    && toolResult.paused === true && 'clarification' in toolResult && toolResult.clarification)
}

export const AGENTIC_TOOL_SPECS = [
  {
    type: 'function',
    function: {
      name: 'reflect',
      description: '★ 在多步任务里每完成一个关键动作后调一次,简短复盘(不超过 3 行)→ 让你下一步决策更准.observation 写刚才发生的事实(成功/失败/输出要点);what_worked / what_didnt 选填;next_step 写下一步具体要做什么,或 "done" 表示任务完成;confidence ∈ low|medium|high.这个工具没有副作用,只产出可观察的反思事件.',
      parameters: {
        type: 'object',
        properties: {
          observation: { type: 'string', description: '事实(刚才工具调用的结果要点,不要编造)' },
          what_worked: { type: 'string', description: '选填:有效的部分' },
          what_didnt: { type: 'string', description: '选填:没奏效或意外的部分' },
          next_step: { type: 'string', description: '下一步具体行动(或 "done")' },
          confidence: { type: 'string', enum: VALID_CONFIDENCE },
        },
        required: ['observation', 'next_step'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'request_clarification',
      description: 'Pause and ask a focused clarifying question ONLY for genuine scope ambiguity or irreversible trade-offs not resolvable by inspecting files. Offer 2-4 concrete options.',
      parameters: {
        type: 'object',
        properties: {
          question: { type: 'string', description: 'Concise question (1-2 sentences).' },
          why: { type: 'string', description: 'Brief reason this choice matters.' },
          blocker_kind: { type: 'string', enum: VALID_BLOCKER_KINDS },
          options: { type: 'array', description: 'Optional 2-5 concrete choices.', items: { type: 'string' } },
        },
        required: ['question'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'request_directory',
      description: 'Request directory access only after a path-authorization failure (unneeded in bypass mode). Use read_write to create, edit, patch, rename, or delete files; read_only for inspection.',
      parameters: {
        type: 'object',
        properties: {
          purpose: { type: 'string', description: 'Why directory access is needed.' },
          access_mode: { type: 'string', enum: VALID_DIRECTORY_ACCESS_MODES, default: 'read_only', description: 'Least privilege: file changes require read_write; inspection uses read_only.' },
          suggested_path: { type: 'string', description: 'Optional path hint.' },
        },
        required: ['purpose'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'sleep_until',
      description: 'Pause this durable job until a future ISO timestamp, keeping conversation and tool state.',
      parameters: {
        type: 'object',
        properties: {
          wake_at: { type: 'string', description: 'Future ISO-8601 timestamp with timezone.' },
          reason: { type: 'string', description: 'What to check after waking.' },
        },
        required: ['wake_at'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'inspect_visual_artifact',
      description: 'Render a page/slide of a local .pptx, .docx, .pdf, or .html to PNG for visual layout inspection.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Local artifact path.' },
          page: { type: 'integer', minimum: 1, default: 1, description: '1-based page/slide.' },
          width: { type: 'integer', minimum: 480, maximum: 1920, default: 1280 },
          height: { type: 'integer', minimum: 360, maximum: 2400, default: 800 },
        },
        required: ['path'],
      },
    },
  },
]
