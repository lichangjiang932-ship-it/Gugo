// @ts-check
export const ALLOWED_TYPES = ['user', 'feedback', 'project', 'reference']
export const MAX_TITLE = 120
export const MAX_BODY = 4000
export const MEMORY_ERROR_CODES = new Set([
  'MEMORY_MATCH_ABORTED', 'MEMORY_MATCH_SCAN_INCOMPLETE', 'MEMORY_SEARCH_INDEX_INCOMPLETE',
  'MEMORY_SEARCH_INDEX_STALE', 'MEMORY_AGENT_NOT_FOUND',
])

export const MEMORY_TOOL_SPECS = [
  {
    type: 'function',
    function: {
      name: 'remember',
      description: [
        '★ 把一条跨会话有用的事实存进长期记忆,下次对话会自动带回来。',
        '什么时候用:用户告诉你他的项目路径 / 技术栈 / 偏好 / 约定 / 反复要纠正你的同一件事。',
        '什么时候不用:只在本轮有用的中间结论、可以随时重新查到的代码细节、大段原文。',
        '同名 title 会覆盖而不是新增,所以修正旧认知就用同一个 title 再写一次。',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            enum: ALLOWED_TYPES,
            description: 'user=用户本人偏好/身份;project=项目背景与约定;feedback=用户对你的纠正;reference=参考资料',
          },
          title: { type: 'string', description: '简短标题,同名会覆盖(如「money 项目路径」)' },
          body: { type: 'string', description: '具体内容,一两句话说清楚,别抄大段原文' },
        },
        required: ['type', 'title', 'body'],
      },
    },
  },
]
