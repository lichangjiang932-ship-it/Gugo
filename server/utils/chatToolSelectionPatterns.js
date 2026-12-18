// Read-only / mutation boundary patterns extracted from chatToolSelection.js.
// Pure declarative patterns and one clause classifier; no runtime state.

export const EXPLICIT_READ_ONLY = /\b(?:read[- ]only|no[- ]write)\b|\b(?:do not|don't|never|without)\b.{0,24}\b(?:change|modify|edit|write|delete|remove|rename|move|patch|mutate)\b|\u53ea\u8bfb|\u4ec5(?:\u67e5\u770b|\u5206\u6790|\u68c0\u67e5)|\u4e0d\u8981.{0,16}(?:\u4fee\u6539|\u7f16\u8f91|\u5199\u5165|\u5220\u9664|\u79fb\u9664|\u91cd\u547d\u540d|\u79fb\u52a8|\u6253\u8865\u4e01|\u6539\u52a8|\u53d8\u66f4|\u4fee\u590d)/i
export const ANALYSIS_ONLY_REQUEST = /^\s*(?:\u8bf7)?\s*(?:\u5206\u6790|\u89e3\u91ca|\u8bf4\u660e|\u8bc4\u4f30|\u5ba1\u67e5|\u8ba8\u8bba|\u68b3\u7406|\u603b\u7ed3|\u5217\u51fa|\u8bc6\u522b)/i
export const LOCAL_FILE_TARGET_REFERENCE = /(?:^|[\s"'`(])(?:[a-z]:[\\/]|\.\.?[\\/]|\/)(?:[^\r\n"'`]+[\\/])*[^\r\n"'`]+\.[a-z0-9]{1,12}(?=$|[\s"'`),.;:\uff0c\u3002\uff1b\uff1a\uff01\uff1f])/iu
export const LOCAL_FILE_MUTATION_DIRECTIVE = /\b(?:write|save|create|edit|modify|update|patch|fix|delete|remove|rename|move)\b|(?:写入|保存|创建|新建|编辑|修改|更新|修复|删除|移除|重命名|移动)/i
export const LOCAL_LAYOUT_WRITE_BOUNDARY = /\b(?:do not|don't|never)\s+write\s+(?:below|above|outside|past|beyond|within|inside|in|on)\b[^\r\n.!?]{0,80}\b(?:line|margin|box|area|region|field|space|page|section)\b[^\r\n.!?]*/gi
export const CODE_INTERFACE_PRESERVATION = /(^|[.!?;,，。；\r\n])\s*(?:(?:do not|don't|never)\s+(?:change|modify|rename|alter)\s+(?:the\s+)?(?:(?:(?:exported|public|existing|current)\s+)?(?:function|method|class)\s+(?:names?|signatures?)|(?:(?:public|exported|existing|current)\s+)?API|(?:return|output)\s+(?:shape|type))|(?:不要|不得|禁止)(?:修改|改动|更改|重命名)(?:导出(?:的)?函数名|函数签名|公共接口|公开API|返回(?:值)?(?:结构|类型)))(?=[ \t]*(?:[.!?;,，。；\r\n]|$))/giu
export const CODE_IMMUTABILITY_CONTRACT = /(^|[.!?;,，。；\r\n])\s*(?:(?:do not|don't|never)\s+mutate\s+(?:the\s+|its\s+)?(?:inputs?|arguments?|args|params?|parameters?|arrays?|objects?|records?|lists?|items?|template(?:\s+or\s+values?)?)\b[^.!?;,\r\n]{0,24}|(?:不要|不得|禁止)(?:修改|改动|变更)(?:原|输入)?(?:入参|参数|输入对象|输入数组))(?=[ \t]*(?:[.!?;,，。；\r\n]|$))/giu
export const EN_VALIDATION_ASSET = String.raw`(?:\x60?package\.json\x60?|(?:the\s+)?(?:existing\s+)?(?:unit\s+)?tests?(?:\s+(?:files?|fixtures?|suite))?)`
// Only these complete comma-separated actions describe file-only execution;
// an unknown continuation (especially any/source files) keeps the read-only boundary.
export const EN_FILE_ONLY_RESTRICTIONS = String.raw`(?:[ \t]*,[ \t]*(?:(?:and|or)[ \t]+)?(?:add(?:\s+new)?\s+files?|run\s+(?:shell\s+)?commands?))*`
export const ZH_VALIDATION_ASSET = String.raw`(?:\x60?package\.json\x60?|测试文件|测试用例|测试)`
export const VALIDATION_ASSET_PRESERVATION = new RegExp([
  String.raw`(^|[.!?;。；\r\n])\s*(?:`,
  String.raw`(?:do not|don't|never)\s+(?:(?:fetch|download)\s+anything\s+or\s+)?(?:change|modify|edit|rewrite)\s+`,
  EN_VALIDATION_ASSET, String.raw`(?:\s+(?:or|and)\s+`, EN_VALIDATION_ASSET, String.raw`)*`, EN_FILE_ONLY_RESTRICTIONS, '|',
  String.raw`(?:不要|不得|禁止)\s*(?:修改|编辑|改动|更改)\s*`,
  ZH_VALIDATION_ASSET, String.raw`(?:\s*(?:或|和|及)\s*`, ZH_VALIDATION_ASSET, String.raw`)*)`,
  String.raw`(?=[ \t]*(?:[.!?](?=\s|$)|[。！？；;\r\n]|$))`,
].join(''), 'giu')
export const SOURCE_IMPLEMENTATION_CLAUSE = /^(?:(?:please|also|then|and)\s+)*(?:(?:fix|repair|edit|modify|change|update|rewrite|refactor|implement)\s+|(?:请|然后|并且)?\s*(?:修改|编辑|修复|更新|重构|实现))/iu
export const DIAGNOSE_FIX_CLAUSE = /^(?:(?:please|also|then|and)\s+)*diagnose\s+and\s+fix\s+/iu
export const DIAGNOSE_FIX_SOURCE_ORDER = /^(?:all|the|these)\s+(?:[a-z][\w-]*\s+){0,4}(?:bugs?|defects?)\b[^.!?;]*\b(?:across|throughout)\s+(?:the\s+)?(?:codebase|source\s+code|repository|repo|project)\b/iu
export const DIAGNOSE_FIX_RESPONSE_ONLY = /\b(?:in|within)\s+(?:(?:your|the|this)\s+)?(?:answer|response|reply|chat)\b/iu
export const NO_FILE_EDITS_DIRECTIVE = /(?:^|[.!?;\r\n])\s*(?:[-*+•][ \t]+)?(?:\*{1,2}|_{1,2})?no\s+(?:(?:source\s+)?file|workspace)\s+(?:edits?|changes?|writes?|modifications?)(?:[ \t]*,[ \t]*please)?[ \t]*(?=[.!?;\r\n*_]|$)/iu
export const STANDALONE_VALIDATION_TARGET = new RegExp(String.raw`^[ \t]*(?:(?:[-*+•]|\d+[.)])[ \t]+)?` + EN_VALIDATION_ASSET
  + String.raw`(?=[ \t,;:.]|$)`, 'imu')
export const VALIDATION_ASSET_IN_CLAUSE = /\bpackage\.json\b|\btests?\b|测试/iu
export const VALIDATION_ONLY_ACTION = /\b(?:and|then)\s+(?:run|verify|check)\s+(?:npm\s+test|(?:the\s+)?(?:unit\s+)?tests?)\b|(?:然后|并且|再)\s*(?:运行|执行|跑)\s*(?:npm\s+test\b|(?:单元)?测试)/giu

export function hasSeparateSourceImplementationOrder(text) {
  const prose = text.replace(/```[\s\S]*?```/gu, ' ')
  const clauses = prose.replace(/(?<=[.!?;。！？；])(?:\*{1,3}|_{1,3})(?=\s|$)/gu, '')
    .split(/(?<=[.!?;])(?:\s+|$)|(?<=[。！？；])|\r?\n/u)
    .map(clause => clause.trim().replace(/^(?:[-*+•]|\d+[.)])[ \t]+/u, '').replace(/^(?:\*{1,3}|_{1,3})(?=\S)/u, ''))
  const direct = clauses.filter(clause => !/[?？]$/u.test(clause) && SOURCE_IMPLEMENTATION_CLAUSE.test(clause))
  const diagnostics = clauses.filter(clause => DIAGNOSE_FIX_CLAUSE.test(clause))
  // The compound form relaxes the scoped contract only for a complete,
  // affirmative codebase defect order. A quote or detached validation target
  // makes it ambiguous even when the previous line ended with a period.
  if (diagnostics.length && (/['"“‘][ \t]*\r?\n/u.test(prose) || STANDALONE_VALIDATION_TARGET.test(prose)
    || diagnostics.some(clause => !/[.!;。！；]$/u.test(clause) || DIAGNOSE_FIX_RESPONSE_ONLY.test(clause)
      || !DIAGNOSE_FIX_SOURCE_ORDER.test(clause.replace(DIAGNOSE_FIX_CLAUSE, ''))))) return false
  const orders = [...direct, ...diagnostics]
  return orders.length > 0 && orders.every(clause => !VALIDATION_ASSET_IN_CLAUSE.test(clause.replace(VALIDATION_ONLY_ACTION, ' ')))
}
export const NON_CLAIMING_REPORT_BOUNDARY = /\b(?:do not|don't|never|without)\s+(?:claim(?:ing)?|pretend(?:ing)?|stat(?:e|ing)|report(?:ing)?|say(?:ing)?)\b[^.!?;,\r\n]{0,48}/gi
export const SCOPED_READ_ONLY_VERIFIER = /(?:\b(?:separate|independent)\s+)?\bread[- ]only\b(?=\s+(?:(?:verification|validation|checker|validator|script|tool)\b|[\w.-]*(?:verify|validat|check)[\w.-]*\.(?:py|js|ts|mjs|cjs|sh|ps1)\b))|(?:\u53e6\u5199|\u53e6\u5efa|\u5355\u72ec|\u72ec\u7acb|\u53e6\u5916)?\s*\u53ea\u8bfb(?=\s*(?:(?:\u9a8c\u8bc1|\u6821\u9a8c|\u68c0\u67e5)(?:\u811a\u672c|\u5668|\u7a0b\u5e8f|\u5de5\u5177)?|[\w.-]*(?:verify|validat|check)[\w.-]*\.(?:py|js|ts|mjs|cjs|sh|ps1)\b))/gi
export const GLOBAL_READ_ONLY = /\b(?:do not|don't|never)\b[^\r\n.!?;]{0,48}\b(?:change|modify|edit|write|delete|remove|rename|move|patch|mutate)\b[^\r\n.!?;]{0,32}\b(?:any|all)\s+(?:files?|documents?|artifacts?)\b|\b(?:read[- ]only|no[- ]write)\b[^\r\n.!?;]{0,32}\b(?:entire|whole|all)\s+(?:project|repository|repo|workspace)\b|\b(?:entire|whole)\s+(?:project|repository|repo|workspace)\b[^\r\n.!?;]{0,32}\b(?:read[- ]only|no[- ]write)\b|(?:\u4e0d\u8981|\u4e0d\u5f97|\u7981\u6b62)[^\r\n\u3002\uff1b]{0,32}(?:\u4fee\u6539|\u7f16\u8f91|\u5199\u5165|\u5220\u9664|\u79fb\u52a8|\u91cd\u547d\u540d)[^\r\n\u3002\uff1b]{0,24}(?:\u4efb\u4f55|\u6240\u6709)(?:\u6587\u4ef6|\u6587\u6863|\u4ea7\u7269)|(?:\u6574\u4e2a|\u5168\u90e8)(?:\u9879\u76ee|\u4ed3\u5e93|\u5de5\u4f5c\u533a)[^\r\n\u3002\uff1b]{0,24}(?:\u53ea\u8bfb|\u4ec5\u67e5\u770b|\u4ec5\u5206\u6790|\u4e0d\u8981\u4fee\u6539)/i
export const SCOPED_SOURCE_READ_ONLY_BOUNDARY = /\b(?:do not|don't|never)\b[^\r\n.!?;]{0,40}\b(?:change|modify|edit|write|delete|remove|rename|move|patch|mutate)\b[^\r\n.!?;]{0,24}\b(?:the\s+|this\s+)?(?:source|input|original)\s+(?:pdf|file|document|image)\b|(?:\u4e0d\u8981|\u4e0d\u5f97|\u7981\u6b62)[^\r\n\u3002\uff1b]{0,32}(?:\u4fee\u6539|\u7f16\u8f91|\u5199\u5165|\u8986\u76d6|\u5220\u9664|\u79fb\u52a8|\u91cd\u547d\u540d)[^\r\n\u3002\uff1b]{0,24}(?:\u6e90|\u8f93\u5165|\u539f\u59cb)(?:\s*PDF|\u6587\u4ef6|\u6587\u6863|\u56fe\u7247)/i
export const SCOPED_CONTENT_PRESERVATION_BOUNDARY = /\b(?:do not|don't|never)\b[^\r\n.!?;]{0,40}\b(?:change|modify|edit|rewrite|alter)\b[^\r\n.!?;]{0,24}\b(?:the\s+|this\s+)?(?:article(?:'s)?(?:\s+(?:content|text|wording))?|body(?:\s+(?:content|text))?|copy|wording|text\s+content)\b|(?:\u4e0d\u8981|\u4e0d\u5f97|\u7981\u6b62)[^\r\n\u3002\uff1b]{0,24}(?:\u4fee\u6539|\u7f16\u8f91|\u6539\u52a8|\u53d8\u66f4|\u6539\u5199)[^\r\n\u3002\uff1b]{0,20}(?:(?:\u8fd9\u7bc7|\u8be5\u7bc7|\u539f\u59cb|\u6e90)?\u6587\u7ae0(?:\u7684)?(?:\u5185\u5bb9|\u6587\u5b57|\u63aa\u8f9e)?|\u6b63\u6587(?:\u7684)?(?:\u5185\u5bb9|\u6587\u5b57|\u63aa\u8f9e)?|\u539f\u6587(?:\u7684)?(?:\u5185\u5bb9|\u6587\u5b57|\u63aa\u8f9e)?|\u6587\u672c\u5185\u5bb9|\u6587\u5b57\u5185\u5bb9|\u6587\u6848|\u63aa\u8f9e)/i
export const SCOPED_CONTENT_FIDELITY_BOUNDARY = /\b(?:preserve|keep|retain)\b[^\r\n.!?;]{0,80}\b(?:article|body|text|wording|content)\b[^\r\n.!?;]{0,80}\b(?:do not|don't|never)\b[^\r\n.!?;]{0,32}\b(?:change|modify|edit|polish|delete|remove|add|rewrite|alter)\b[^\r\n.!?;]{0,32}\b(?:content|text|wording|paragraphs?|spelling|grammar|punctuation)\b|(?:\u4fdd\u7559|\u4fdd\u6301)[^\r\n\u3002\uff1b]{0,80}(?:\u6587\u7ae0|\u6b63\u6587|\u539f\u6587)[^\r\n\u3002\uff1b]{0,80}(?:\u4e0d\u8981|\u4e0d\u5f97|\u7981\u6b62)[^\r\n\u3002\uff1b]{0,32}(?:\u4fee\u6539|\u7f16\u8f91|\u6da6\u8272|\u5220\u51cf|\u589e\u52a0|\u6539\u5199)[^\r\n\u3002\uff1b]{0,24}(?:\u5185\u5bb9|\u6587\u5b57|\u6bb5\u843d|\u62fc\u5199|\u8bed\u6cd5|\u6807\u70b9)/i
export const READ_ONLY_EXPLANATION_QUESTION = /^(?:(?:\u8bf7)?(?:\u89e3\u91ca|\u8bf4\u660e)?\s*(?:\u4e3a\u4ec0\u4e48|\u4e3a\u4f55|\u600e\u4e48)|(?:can\s+you\s+)?(?:explain\s+)?(?:why|how)).*(?:\u53ea\u8bfb|read[- ]only).*[?\uff1f]\s*$/iu
export const EXECUTION_CONTINUATION = /^(?:continue(?:\s+(?:with\s+)?(?:it|this|the\s+(?:work|changes?|implementation)))?|go\s+ahead|proceed|try\s+again|redo|approved?|i\s+(?:approve|authorize\s+you)(?:\s+to\s+(?:continue|proceed|execute|make\s+the\s+changes?))?|\u7ee7\u7eed(?:\u6267\u884c|\u5904\u7406|\u4fee\u6539|\u5b8c\u6210|\u505a|\u4e0b\u53bb)?(?:\u5427)?|\u63a5\u7740(?:\u505a|\u6267\u884c|\u5904\u7406|\u5b8c\u6210)?|\u91cd\u6765|\u91cd\u505a|\u91cd\u5199|\u518d\u8bd5\u4e00\u6b21|\u518d\u6765\u4e00\u6b21|\u6211(?:\u540c\u610f|\u6279\u51c6|\u6388\u6743\u7ed9\u4f60)(?:[\s,\uff0c]*(?:\u7ee7\u7eed|\u6267\u884c|\u4fee\u6539|\u5904\u7406|\u64cd\u4f5c))?|\u6388\u6743\u7ed9\u4f60(?:[\s,\uff0c]*(?:\u7ee7\u7eed|\u6267\u884c|\u4fee\u6539|\u5904\u7406|\u64cd\u4f5c))?|\u4f60\u6765(?:\u64cd\u4f5c|\u5904\u7406|\u5b8c\u6210|\u4fee\u590d))[.!?\u3002\uff01\uff1f\s]*$/i
export const EXECUTION_REVISION = /^(?:(?:(?:\u628a|\u5c06)?(?:\u5b83|\u8fd9\u4e2a|\u8be5)?(?:\u9875\u9762|\u7f51\u7ad9|\u7f51\u9875|\u6587\u4ef6|\u56fe\u7247|\u80cc\u666f|\u989c\u8272|\u5b57\u4f53|\u5e03\u5c40|\u52a8\u753b|\u6548\u679c|\u5361\u7247)?\s*(?:\u518d|\u7a0d\u5fae|\u66f4|\u6709\u70b9)(?:\u6df1|\u6d45|\u5927|\u5c0f|\u4eae|\u6697|\u5feb|\u6162|\u7acb\u4f53|\u5706\u6da6|\u7d27\u51d1|\u6e05\u6670|\u660e\u663e|\u7a81\u51fa|\u73b0\u4ee3|\u7b80\u6d01)(?:\u4e00\u70b9|\u4e00\u4e9b|\u70b9|\u4e9b)?|(?:\u628a|\u5c06)?(?:\u5b83|\u8fd9\u4e2a|\u8be5)?(?:\u9875\u9762|\u7f51\u7ad9|\u7f51\u9875|\u6587\u4ef6|\u56fe\u7247|\u80cc\u666f|\u989c\u8272|\u5b57\u4f53|\u5e03\u5c40|\u52a8\u753b|\u6548\u679c|\u5361\u7247)?\s*(?:\u518d)?(?:\u6362\u6210|\u6539\u6210|\u8c03\u6210|\u505a\u6210|\u52a0\u6df1|\u8c03\u6697|\u589e\u52a0|\u6dfb\u52a0|\u52a0\u4e0a|\u53bb\u6389|\u5220\u9664|\u79fb\u9664|\u8c03\u6574|\u4f18\u5316|\u5b8c\u5584|\u4fee\u6539|\u4fee\u590d|\u66ff\u6362|\u6539\u4e00?\u4e0b|\u6539\u6539).{0,100}|(?:\u8fd9\u4e2a|\u8fd9\u7248|\u521a\u624d\u7684)?\s*(?:\u4e0d\u591f\u597d|\u4e0d\u884c|\u6ca1\u505a\u597d|\u8fd8\u6709\u95ee\u9898|\u6548\u679c\u4e0d\u597d).{0,80})|(?:(?:make|change|turn|set)\s+(?:it|this|the\s+(?:page|site|file|image|background|color|layout))\b.{0,100}|(?:a\s+(?:little|bit)\s+)?(?:darker|lighter|bigger|smaller|faster|slower|clearer|rounder|more\s+(?:dynamic|compact|modern|prominent|three-dimensional))|(?:add|remove|delete|replace|adjust|tweak|revise|update|not\s+good\s+enough)\b.{0,100}))[.!?\u3002\uff01\uff1f\s]*$/iu
// Follow-up revisions are often phrased as an invariant instead of an edit
// command (for example, "no matter how I rotate it, every image must keep
// facing me"). This pattern is deliberately usable only through
// shouldInheritExecutionIntent, where a real preceding execution request is
// required and explicit answer/read-only modes still win.
export const EXECUTION_REVISION_REQUIREMENT = /^(?:(?:\u65e0\u8bba|\u4e0d\u7ba1).{1,120}(?:\u56fe\u7247|\u56fe\u50cf|\u5361\u7247|\u9875\u9762|\u7f51\u9875|\u52a8\u753b|\u5143\u7d20|\u6587\u5b57|\u6807\u9898|\u80cc\u666f|\u6309\u94ae|\u6587\u4ef6|\u4ee3\u7801|\u5e03\u5c40|\u6548\u679c).{0,100}(?:\u8981|\u5fc5\u987b|\u59cb\u7ec8|\u4e00\u76f4|\u4fdd\u6301).{0,100}|(?:\u8ba9|\u786e\u4fdd|\u4fdd\u8bc1|\u4fdd\u6301)(?=.{0,140}(?:\u56fe\u7247|\u56fe\u50cf|\u5361\u7247|\u9875\u9762|\u7f51\u9875|\u52a8\u753b|\u5143\u7d20|\u6587\u5b57|\u6807\u9898|\u80cc\u666f|\u6309\u94ae|\u6587\u4ef6|\u4ee3\u7801|\u5e03\u5c40|\u6548\u679c)).{1,140}|(?:\u56fe\u7247|\u56fe\u50cf|\u5361\u7247|\u9875\u9762|\u7f51\u9875|\u52a8\u753b|\u5143\u7d20|\u6587\u5b57|\u6807\u9898|\u80cc\u666f|\u6309\u94ae|\u6587\u4ef6|\u4ee3\u7801|\u5e03\u5c40|\u6548\u679c)\s*(?:\u8981|\u5fc5\u987b|\u5e94\u8be5|\u9700\u8981)\s*(?:\u59cb\u7ec8|\u4e00\u76f4|\u4fdd\u6301|\u6c38\u8fdc).{0,100}|(?:ensure|keep|make\s+sure)\b(?=.{0,140}\b(?:image|card|page|element|title|background|button|file|code|layout|effect)\b).{1,140}|(?:(?:the|each|every)\s+)?(?:image|card|page|element|title|background|button|file|code|layout|effect)\b.{0,48}\b(?:must|should|needs?\s+to|always)\b.{0,100})[.!?\u3002\uff01\uff1f\s]*$/iu
export const RESPONSE_ONLY_REQUIREMENT = /\b(?:explain|describe|answer|reply|respond)\b|\bin\s+(?:your|the)\s+(?:answer|response|reply)\b|(?:\u89e3\u91ca|\u8bf4\u660e|\u56de\u7b54|\u7b54\u590d|\u56de\u590d|\u544a\u77e5)/iu

// Code generation and execution requests get the execution toolset even when
// no file target is named. Otherwise the model receives read-only tools only
// and tells the user "this environment has no code execution tools" although
// bash_exec / run_command are available and approval-gated.
export const CODE_EXECUTION_INTENT = new RegExp(
  [
    // 中文:写/生成/实现/创建/修复 + 代码/脚本/函数/程序/工具/接口/爬虫 或语言名
    '(?:(?:\u5199|\u7f16\u5199|\u751f\u6210|\u5b9e\u73b0|\u521b\u5efa|\u4fee\u590d|\u5e2e\u6211\u5199|\u505a\u4e00\u4e2a?)[^\r\n\u3002\uff01\uff1f!?,\uff0c;\uff1b]{0,12}(?:\u4ee3\u7801|\u811a\u672c|\u51fd\u6570|\u7a0b\u5e8f|\u5de5\u5177|\u63a5\u53e3|\u722c\u866b|python|javascript|bash|shell))',
    // 中文:运行/执行/测试/跑 + 代码/脚本/命令/程序
    '(?:(?:\u8fd0\u884c|\u6267\u884c|\u6d4b\u8bd5|\u8dd1\u4e00\u4e0b|\u8dd1|\u8bd5\u8bd5|\u9a8c\u8bc1)[^\r\n\u3002\uff01\uff1f!?,\uff0c;\uff1b]{0,8}(?:\u4ee3\u7801|\u811a\u672c|\u547d\u4ee4|\u7a0b\u5e8f|python|script|code))',
    // 英文:write/create/generate/implement/build + code/script/function/program
    '(?:\\b(?:write|create|generate|implement|build|code)\\b[^\r\n.!?]{0,30}\\b(?:code|script|function|program|python|javascript|bash|shell)\\b)',
    // 英文:run/execute/test/try + code/script/command/program
    '(?:\\b(?:run|execute|test|try)\\b[^\r\n.!?]{0,12}\\b(?:code|script|command|program|python)\\b)',
  ].join('|'),
  'i',
)

// Compact discovery floor (3 small schemas: search_tools, load_skill, web_search).
// File/codebase tools join on local/doc/workspace intent; all other authorized tools stay in search_tools.
