// @ts-check
export const EXPERIENCE_TOOL_SPECS = [
  {
    type: 'function',
    function: {
      name: 'record_experience',
      description: [
        '★ 把这一次"踩坑 → 解决"记进工作区经验日志,供后续抽象成规则和技能。',
        '什么时候用:任务完成且过程有值得复用的东西时;或一次失败/报错被你真正解决之后。',
        '什么时候不用:常规操作、一句话就能重新查到的事实(那用 remember)、还没解决的猜测、大段代码或日志原文。',
        'blocker 可以留空(顺利做完的任务没有坑),但 goal / solution / evidence 必须写。',
        'evidence 必须指向真实存在的东西(turn id、文件路径、报错原文片段),没有证据的经验会被拒收。',
        '每个字段一句话说清楚,不要抄代码;真正的细节留在文件和提交里。',
      ].join('\n'),
      parameters: {
        type: 'object',
        properties: {
          goal: { type: 'string', description: '这次原本要做什么(一句话)' },
          blocker: { type: 'string', description: '遇到了什么报错或阻碍(没有就省略)' },
          solution: { type: 'string', description: '最后用什么工具或改动解决的(一句话)' },
          evidence: { type: 'string', description: '证据:turns/文件路径/报错原文片段,指向真实存在的东西' },
          topic: { type: 'string', description: '简短主题,便于归类(如 sidebar-browser、pptx-verification)' },
          scope: { type: 'string', enum: ['user', 'project'], description: 'project=只在这个项目成立;user=跨项目通用' },
        },
        required: ['goal', 'solution', 'evidence'],
        additionalProperties: false,
      },
    },
  },
]

export const EXPERIENCE_TOOL_NAMES = Object.freeze(EXPERIENCE_TOOL_SPECS.map((spec) => spec.function.name))
