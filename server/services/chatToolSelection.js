import { stableUniqueSpecs, toolName } from './chatToolSpecOrdering.js'
import { CONNECTOR_TOOL_NAMES } from './connectorTools.js'
import { getDynamicToolSpecRegistrationId } from './toolRegistry.js'
import { resolveTurnToolPolicy } from './turnToolSpecs.js'
import { classifySingleFileHtmlIntent, resolveArtifactDeliveryTargets } from '../../shared/artifactIntent.js'
import {
  isToolFreeResponseRequest,
  hasMutationExecutionIntent,
  isExecutionCapabilityChallenge,
  normalizeTurnIntentMode,
  shouldRequireExecution,
} from '../utils/executionIntent.js'

const EXPLICIT_READ_ONLY = /\b(?:read[- ]only|no[- ]write)\b|\b(?:do not|don't|never|without)\b.{0,24}\b(?:change|modify|edit|write|delete|remove|rename|move|patch|mutate)\b|\u53ea\u8bfb|\u4ec5(?:\u67e5\u770b|\u5206\u6790|\u68c0\u67e5)|\u4e0d\u8981.{0,16}(?:\u4fee\u6539|\u7f16\u8f91|\u5199\u5165|\u5220\u9664|\u79fb\u9664|\u91cd\u547d\u540d|\u79fb\u52a8|\u6253\u8865\u4e01|\u6539\u52a8|\u53d8\u66f4|\u4fee\u590d)/i
const ANALYSIS_ONLY_REQUEST = /^\s*(?:\u8bf7)?\s*(?:\u5206\u6790|\u89e3\u91ca|\u8bf4\u660e|\u8bc4\u4f30|\u5ba1\u67e5|\u8ba8\u8bba|\u68b3\u7406|\u603b\u7ed3|\u5217\u51fa|\u8bc6\u522b)/i
const LOCAL_FILE_TARGET_REFERENCE = /(?:^|[\s"'`(])(?:[a-z]:[\\/]|\.\.?[\\/]|\/)(?:[^\r\n"'`]+[\\/])*[^\r\n"'`]+\.[a-z0-9]{1,12}(?=$|[\s"'`),.;:\uff0c\u3002\uff1b\uff1a\uff01\uff1f])/iu
const LOCAL_FILE_MUTATION_DIRECTIVE = /\b(?:write|save|create|edit|modify|update|patch|fix|delete|remove|rename|move)\b|(?:写入|保存|创建|新建|编辑|修改|更新|修复|删除|移除|重命名|移动)/i
const LOCAL_LAYOUT_WRITE_BOUNDARY = /\b(?:do not|don't|never)\s+write\s+(?:below|above|outside|past|beyond|within|inside|in|on)\b[^\r\n.!?]{0,80}\b(?:line|margin|box|area|region|field|space|page|section)\b[^\r\n.!?]*/gi
const CODE_INTERFACE_PRESERVATION = /(^|[.!?;,，。；\r\n])\s*(?:(?:do not|don't|never)\s+(?:change|modify|rename|alter)\s+(?:the\s+)?(?:(?:(?:exported|public|existing|current)\s+)?(?:function|method|class)\s+(?:names?|signatures?)|(?:(?:public|exported|existing|current)\s+)?API|(?:return|output)\s+(?:shape|type))|(?:不要|不得|禁止)(?:修改|改动|更改|重命名)(?:导出(?:的)?函数名|函数签名|公共接口|公开API|返回(?:值)?(?:结构|类型)))(?=[ \t]*(?:[.!?;,，。；\r\n]|$))/giu
const CODE_IMMUTABILITY_CONTRACT = /(^|[.!?;,，。；\r\n])\s*(?:(?:do not|don't|never)\s+mutate\s+(?:the\s+|its\s+)?(?:inputs?|arguments?|args|params?|parameters?|arrays?|objects?|records?|lists?|items?|template(?:\s+or\s+values?)?)\b[^.!?;,\r\n]{0,24}|(?:不要|不得|禁止)(?:修改|改动|变更)(?:原|输入)?(?:入参|参数|输入对象|输入数组))(?=[ \t]*(?:[.!?;,，。；\r\n]|$))/giu
const EN_VALIDATION_ASSET = String.raw`(?:\x60?package\.json\x60?|(?:the\s+)?(?:existing\s+)?(?:unit\s+)?tests?(?:\s+(?:files?|fixtures?|suite))?)`
// Only these complete comma-separated actions describe file-only execution;
// an unknown continuation (especially any/source files) keeps the read-only boundary.
const EN_FILE_ONLY_RESTRICTIONS = String.raw`(?:[ \t]*,[ \t]*(?:(?:and|or)[ \t]+)?(?:add(?:\s+new)?\s+files?|run\s+(?:shell\s+)?commands?))*`
const ZH_VALIDATION_ASSET = String.raw`(?:\x60?package\.json\x60?|测试文件|测试用例|测试)`
const VALIDATION_ASSET_PRESERVATION = new RegExp([
  String.raw`(^|[.!?;。；\r\n])\s*(?:`,
  String.raw`(?:do not|don't|never)\s+(?:(?:fetch|download)\s+anything\s+or\s+)?(?:change|modify|edit|rewrite)\s+`,
  EN_VALIDATION_ASSET, String.raw`(?:\s+(?:or|and)\s+`, EN_VALIDATION_ASSET, String.raw`)*`, EN_FILE_ONLY_RESTRICTIONS, '|',
  String.raw`(?:不要|不得|禁止)\s*(?:修改|编辑|改动|更改)\s*`,
  ZH_VALIDATION_ASSET, String.raw`(?:\s*(?:或|和|及)\s*`, ZH_VALIDATION_ASSET, String.raw`)*)`,
  String.raw`(?=[ \t]*(?:[.!?](?=\s|$)|[。！？；;\r\n]|$))`,
].join(''), 'giu')
const SOURCE_IMPLEMENTATION_CLAUSE = /^(?:(?:please|also|then|and)\s+)*(?:(?:fix|repair|edit|modify|change|update|rewrite|refactor|implement)\s+|(?:请|然后|并且)?\s*(?:修改|编辑|修复|更新|重构|实现))/iu
const DIAGNOSE_FIX_CLAUSE = /^(?:(?:please|also|then|and)\s+)*diagnose\s+and\s+fix\s+/iu
const DIAGNOSE_FIX_SOURCE_ORDER = /^(?:all|the|these)\s+(?:[a-z][\w-]*\s+){0,4}(?:bugs?|defects?)\b[^.!?;]*\b(?:across|throughout)\s+(?:the\s+)?(?:codebase|source\s+code|repository|repo|project)\b/iu
const DIAGNOSE_FIX_RESPONSE_ONLY = /\b(?:in|within)\s+(?:(?:your|the|this)\s+)?(?:answer|response|reply|chat)\b/iu
const NO_FILE_EDITS_DIRECTIVE = /(?:^|[.!?;\r\n])\s*(?:[-*+•][ \t]+)?(?:\*{1,2}|_{1,2})?no\s+(?:(?:source\s+)?file|workspace)\s+(?:edits?|changes?|writes?|modifications?)(?:[ \t]*,[ \t]*please)?[ \t]*(?=[.!?;\r\n*_]|$)/iu
const STANDALONE_VALIDATION_TARGET = new RegExp(String.raw`^[ \t]*(?:(?:[-*+•]|\d+[.)])[ \t]+)?` + EN_VALIDATION_ASSET
  + String.raw`(?=[ \t,;:.]|$)`, 'imu')
const VALIDATION_ASSET_IN_CLAUSE = /\bpackage\.json\b|\btests?\b|测试/iu
const VALIDATION_ONLY_ACTION = /\b(?:and|then)\s+(?:run|verify|check)\s+(?:npm\s+test|(?:the\s+)?(?:unit\s+)?tests?)\b|(?:然后|并且|再)\s*(?:运行|执行|跑)\s*(?:npm\s+test\b|(?:单元)?测试)/giu

function hasSeparateSourceImplementationOrder(text) {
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
const NON_CLAIMING_REPORT_BOUNDARY = /\b(?:do not|don't|never|without)\s+(?:claim(?:ing)?|pretend(?:ing)?|stat(?:e|ing)|report(?:ing)?|say(?:ing)?)\b[^.!?;,\r\n]{0,48}/gi
const SCOPED_READ_ONLY_VERIFIER = /(?:\b(?:separate|independent)\s+)?\bread[- ]only\b(?=\s+(?:(?:verification|validation|checker|validator|script|tool)\b|[\w.-]*(?:verify|validat|check)[\w.-]*\.(?:py|js|ts|mjs|cjs|sh|ps1)\b))|(?:\u53e6\u5199|\u53e6\u5efa|\u5355\u72ec|\u72ec\u7acb|\u53e6\u5916)?\s*\u53ea\u8bfb(?=\s*(?:(?:\u9a8c\u8bc1|\u6821\u9a8c|\u68c0\u67e5)(?:\u811a\u672c|\u5668|\u7a0b\u5e8f|\u5de5\u5177)?|[\w.-]*(?:verify|validat|check)[\w.-]*\.(?:py|js|ts|mjs|cjs|sh|ps1)\b))/gi
const GLOBAL_READ_ONLY = /\b(?:do not|don't|never)\b[^\r\n.!?;]{0,48}\b(?:change|modify|edit|write|delete|remove|rename|move|patch|mutate)\b[^\r\n.!?;]{0,32}\b(?:any|all)\s+(?:files?|documents?|artifacts?)\b|\b(?:read[- ]only|no[- ]write)\b[^\r\n.!?;]{0,32}\b(?:entire|whole|all)\s+(?:project|repository|repo|workspace)\b|\b(?:entire|whole)\s+(?:project|repository|repo|workspace)\b[^\r\n.!?;]{0,32}\b(?:read[- ]only|no[- ]write)\b|(?:\u4e0d\u8981|\u4e0d\u5f97|\u7981\u6b62)[^\r\n\u3002\uff1b]{0,32}(?:\u4fee\u6539|\u7f16\u8f91|\u5199\u5165|\u5220\u9664|\u79fb\u52a8|\u91cd\u547d\u540d)[^\r\n\u3002\uff1b]{0,24}(?:\u4efb\u4f55|\u6240\u6709)(?:\u6587\u4ef6|\u6587\u6863|\u4ea7\u7269)|(?:\u6574\u4e2a|\u5168\u90e8)(?:\u9879\u76ee|\u4ed3\u5e93|\u5de5\u4f5c\u533a)[^\r\n\u3002\uff1b]{0,24}(?:\u53ea\u8bfb|\u4ec5\u67e5\u770b|\u4ec5\u5206\u6790|\u4e0d\u8981\u4fee\u6539)/i
const SCOPED_SOURCE_READ_ONLY_BOUNDARY = /\b(?:do not|don't|never)\b[^\r\n.!?;]{0,40}\b(?:change|modify|edit|write|delete|remove|rename|move|patch|mutate)\b[^\r\n.!?;]{0,24}\b(?:the\s+|this\s+)?(?:source|input|original)\s+(?:pdf|file|document|image)\b|(?:\u4e0d\u8981|\u4e0d\u5f97|\u7981\u6b62)[^\r\n\u3002\uff1b]{0,32}(?:\u4fee\u6539|\u7f16\u8f91|\u5199\u5165|\u8986\u76d6|\u5220\u9664|\u79fb\u52a8|\u91cd\u547d\u540d)[^\r\n\u3002\uff1b]{0,24}(?:\u6e90|\u8f93\u5165|\u539f\u59cb)(?:\s*PDF|\u6587\u4ef6|\u6587\u6863|\u56fe\u7247)/i
const SCOPED_CONTENT_PRESERVATION_BOUNDARY = /\b(?:do not|don't|never)\b[^\r\n.!?;]{0,40}\b(?:change|modify|edit|rewrite|alter)\b[^\r\n.!?;]{0,24}\b(?:the\s+|this\s+)?(?:article(?:'s)?(?:\s+(?:content|text|wording))?|body(?:\s+(?:content|text))?|copy|wording|text\s+content)\b|(?:\u4e0d\u8981|\u4e0d\u5f97|\u7981\u6b62)[^\r\n\u3002\uff1b]{0,24}(?:\u4fee\u6539|\u7f16\u8f91|\u6539\u52a8|\u53d8\u66f4|\u6539\u5199)[^\r\n\u3002\uff1b]{0,20}(?:(?:\u8fd9\u7bc7|\u8be5\u7bc7|\u539f\u59cb|\u6e90)?\u6587\u7ae0(?:\u7684)?(?:\u5185\u5bb9|\u6587\u5b57|\u63aa\u8f9e)?|\u6b63\u6587(?:\u7684)?(?:\u5185\u5bb9|\u6587\u5b57|\u63aa\u8f9e)?|\u539f\u6587(?:\u7684)?(?:\u5185\u5bb9|\u6587\u5b57|\u63aa\u8f9e)?|\u6587\u672c\u5185\u5bb9|\u6587\u5b57\u5185\u5bb9|\u6587\u6848|\u63aa\u8f9e)/i
const SCOPED_CONTENT_FIDELITY_BOUNDARY = /\b(?:preserve|keep|retain)\b[^\r\n.!?;]{0,80}\b(?:article|body|text|wording|content)\b[^\r\n.!?;]{0,80}\b(?:do not|don't|never)\b[^\r\n.!?;]{0,32}\b(?:change|modify|edit|polish|delete|remove|add|rewrite|alter)\b[^\r\n.!?;]{0,32}\b(?:content|text|wording|paragraphs?|spelling|grammar|punctuation)\b|(?:\u4fdd\u7559|\u4fdd\u6301)[^\r\n\u3002\uff1b]{0,80}(?:\u6587\u7ae0|\u6b63\u6587|\u539f\u6587)[^\r\n\u3002\uff1b]{0,80}(?:\u4e0d\u8981|\u4e0d\u5f97|\u7981\u6b62)[^\r\n\u3002\uff1b]{0,32}(?:\u4fee\u6539|\u7f16\u8f91|\u6da6\u8272|\u5220\u51cf|\u589e\u52a0|\u6539\u5199)[^\r\n\u3002\uff1b]{0,24}(?:\u5185\u5bb9|\u6587\u5b57|\u6bb5\u843d|\u62fc\u5199|\u8bed\u6cd5|\u6807\u70b9)/i
const READ_ONLY_EXPLANATION_QUESTION = /^(?:(?:\u8bf7)?(?:\u89e3\u91ca|\u8bf4\u660e)?\s*(?:\u4e3a\u4ec0\u4e48|\u4e3a\u4f55|\u600e\u4e48)|(?:can\s+you\s+)?(?:explain\s+)?(?:why|how)).*(?:\u53ea\u8bfb|read[- ]only).*[?\uff1f]\s*$/iu
const EXECUTION_CONTINUATION = /^(?:continue(?:\s+(?:with\s+)?(?:it|this|the\s+(?:work|changes?|implementation)))?|go\s+ahead|proceed|try\s+again|redo|approved?|i\s+(?:approve|authorize\s+you)(?:\s+to\s+(?:continue|proceed|execute|make\s+the\s+changes?))?|\u7ee7\u7eed(?:\u6267\u884c|\u5904\u7406|\u4fee\u6539|\u5b8c\u6210|\u505a|\u4e0b\u53bb)?(?:\u5427)?|\u63a5\u7740(?:\u505a|\u6267\u884c|\u5904\u7406|\u5b8c\u6210)?|\u91cd\u6765|\u91cd\u505a|\u91cd\u5199|\u518d\u8bd5\u4e00\u6b21|\u518d\u6765\u4e00\u6b21|\u6211(?:\u540c\u610f|\u6279\u51c6|\u6388\u6743\u7ed9\u4f60)(?:[\s,\uff0c]*(?:\u7ee7\u7eed|\u6267\u884c|\u4fee\u6539|\u5904\u7406|\u64cd\u4f5c))?|\u6388\u6743\u7ed9\u4f60(?:[\s,\uff0c]*(?:\u7ee7\u7eed|\u6267\u884c|\u4fee\u6539|\u5904\u7406|\u64cd\u4f5c))?|\u4f60\u6765(?:\u64cd\u4f5c|\u5904\u7406|\u5b8c\u6210|\u4fee\u590d))[.!?\u3002\uff01\uff1f\s]*$/i
const EXECUTION_REVISION = /^(?:(?:(?:\u628a|\u5c06)?(?:\u5b83|\u8fd9\u4e2a|\u8be5)?(?:\u9875\u9762|\u7f51\u7ad9|\u7f51\u9875|\u6587\u4ef6|\u56fe\u7247|\u80cc\u666f|\u989c\u8272|\u5b57\u4f53|\u5e03\u5c40|\u52a8\u753b|\u6548\u679c|\u5361\u7247)?\s*(?:\u518d|\u7a0d\u5fae|\u66f4|\u6709\u70b9)(?:\u6df1|\u6d45|\u5927|\u5c0f|\u4eae|\u6697|\u5feb|\u6162|\u7acb\u4f53|\u5706\u6da6|\u7d27\u51d1|\u6e05\u6670|\u660e\u663e|\u7a81\u51fa|\u73b0\u4ee3|\u7b80\u6d01)(?:\u4e00\u70b9|\u4e00\u4e9b|\u70b9|\u4e9b)?|(?:\u628a|\u5c06)?(?:\u5b83|\u8fd9\u4e2a|\u8be5)?(?:\u9875\u9762|\u7f51\u7ad9|\u7f51\u9875|\u6587\u4ef6|\u56fe\u7247|\u80cc\u666f|\u989c\u8272|\u5b57\u4f53|\u5e03\u5c40|\u52a8\u753b|\u6548\u679c|\u5361\u7247)?\s*(?:\u518d)?(?:\u6362\u6210|\u6539\u6210|\u8c03\u6210|\u505a\u6210|\u52a0\u6df1|\u8c03\u6697|\u589e\u52a0|\u6dfb\u52a0|\u52a0\u4e0a|\u53bb\u6389|\u5220\u9664|\u79fb\u9664|\u8c03\u6574|\u4f18\u5316|\u5b8c\u5584|\u4fee\u6539|\u4fee\u590d|\u66ff\u6362|\u6539\u4e00?\u4e0b|\u6539\u6539).{0,100}|(?:\u8fd9\u4e2a|\u8fd9\u7248|\u521a\u624d\u7684)?\s*(?:\u4e0d\u591f\u597d|\u4e0d\u884c|\u6ca1\u505a\u597d|\u8fd8\u6709\u95ee\u9898|\u6548\u679c\u4e0d\u597d).{0,80})|(?:(?:make|change|turn|set)\s+(?:it|this|the\s+(?:page|site|file|image|background|color|layout))\b.{0,100}|(?:a\s+(?:little|bit)\s+)?(?:darker|lighter|bigger|smaller|faster|slower|clearer|rounder|more\s+(?:dynamic|compact|modern|prominent|three-dimensional))|(?:add|remove|delete|replace|adjust|tweak|revise|update|not\s+good\s+enough)\b.{0,100}))[.!?\u3002\uff01\uff1f\s]*$/iu
// Follow-up revisions are often phrased as an invariant instead of an edit
// command (for example, "no matter how I rotate it, every image must keep
// facing me"). This pattern is deliberately usable only through
// shouldInheritExecutionIntent, where a real preceding execution request is
// required and explicit answer/read-only modes still win.
const EXECUTION_REVISION_REQUIREMENT = /^(?:(?:\u65e0\u8bba|\u4e0d\u7ba1).{1,120}(?:\u56fe\u7247|\u56fe\u50cf|\u5361\u7247|\u9875\u9762|\u7f51\u9875|\u52a8\u753b|\u5143\u7d20|\u6587\u5b57|\u6807\u9898|\u80cc\u666f|\u6309\u94ae|\u6587\u4ef6|\u4ee3\u7801|\u5e03\u5c40|\u6548\u679c).{0,100}(?:\u8981|\u5fc5\u987b|\u59cb\u7ec8|\u4e00\u76f4|\u4fdd\u6301).{0,100}|(?:\u8ba9|\u786e\u4fdd|\u4fdd\u8bc1|\u4fdd\u6301)(?=.{0,140}(?:\u56fe\u7247|\u56fe\u50cf|\u5361\u7247|\u9875\u9762|\u7f51\u9875|\u52a8\u753b|\u5143\u7d20|\u6587\u5b57|\u6807\u9898|\u80cc\u666f|\u6309\u94ae|\u6587\u4ef6|\u4ee3\u7801|\u5e03\u5c40|\u6548\u679c)).{1,140}|(?:\u56fe\u7247|\u56fe\u50cf|\u5361\u7247|\u9875\u9762|\u7f51\u9875|\u52a8\u753b|\u5143\u7d20|\u6587\u5b57|\u6807\u9898|\u80cc\u666f|\u6309\u94ae|\u6587\u4ef6|\u4ee3\u7801|\u5e03\u5c40|\u6548\u679c)\s*(?:\u8981|\u5fc5\u987b|\u5e94\u8be5|\u9700\u8981)\s*(?:\u59cb\u7ec8|\u4e00\u76f4|\u4fdd\u6301|\u6c38\u8fdc).{0,100}|(?:ensure|keep|make\s+sure)\b(?=.{0,140}\b(?:image|card|page|element|title|background|button|file|code|layout|effect)\b).{1,140}|(?:(?:the|each|every)\s+)?(?:image|card|page|element|title|background|button|file|code|layout|effect)\b.{0,48}\b(?:must|should|needs?\s+to|always)\b.{0,100})[.!?\u3002\uff01\uff1f\s]*$/iu
const RESPONSE_ONLY_REQUIREMENT = /\b(?:explain|describe|answer|reply|respond)\b|\bin\s+(?:your|the)\s+(?:answer|response|reply)\b|(?:\u89e3\u91ca|\u8bf4\u660e|\u56de\u7b54|\u7b54\u590d|\u56de\u590d|\u544a\u77e5)/iu

// Code generation and execution requests get the execution toolset even when
// no file target is named. Otherwise the model receives read-only tools only
// and tells the user "this environment has no code execution tools" although
// bash_exec / run_command are available and approval-gated.
const CODE_EXECUTION_INTENT = new RegExp(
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
const BASE_DISCOVERY_TOOL_NAMES = new Set(['load_skill', 'search_tools', 'web_search'])
const LOCAL_READ_AMBIENT_TOOL_NAMES = new Set([...BASE_DISCOVERY_TOOL_NAMES, 'read_file', 'list_directory', 'grep_code'])
const LOCAL_READ_CORE_TOOL_NAMES = new Set([...LOCAL_READ_AMBIENT_TOOL_NAMES, 'request_directory', 'git_diff', 'request_clarification'])
const LOCAL_MUTATION_REQUIRED_TOOL_NAMES = new Set([...LOCAL_READ_CORE_TOOL_NAMES, 'write_file', 'edit_file', 'apply_patch', 'bash_exec', 'run_project_check'])
const SYMBOL_LOOKUP_INTENT = /\b(?:find_symbol|callers? of|(?:trace|find|list) (?:all )?callers|who calls|call sites?|call graph|find (?:all )?references|(?:usages of|references to)|(?:function|symbol) definition)\b|调用方|调用链|调用关系|调用位置|哪里调用|哪些地方调用|符号定义|函数定义|查找引用|引用位置|哪些测试会受影响/iu
const SCRIPT_PATH = /(?<![\p{L}\p{N}_@./\\-])[\p{L}\p{N}_@./\\-]+\.[cm]?[jt]sx?\b/giu
// Stable orthogonal core toolset for frontier models in `light` loop policy mode (constant KV cache prefix).
export const STABLE_LIGHT_CORE_TOOL_NAMES = Object.freeze(new Set([
  ...LOCAL_READ_CORE_TOOL_NAMES,
  'find_files', 'write_file', 'edit_file', 'apply_patch', 'bash_exec',
  'git_status', 'lsp', 'Agent', 'manage_todos', 'fetch_url',
]))
const CONNECTOR_TOOL_NAME_SET = new Set(CONNECTOR_TOOL_NAMES)
const GENERATOR_TOOL_NAMES = new Set([
  'create_docx', 'create_html_app', 'create_pdf', 'create_pptx', 'create_xlsx',
  'generate_image', 'render_pdf_pages',
])
const LOCAL_CONTEXT_REFERENCE = /(?:网页|网站|页面|幻灯片|演示文稿|文档|表格|工作簿|图片|图像|视频|音频|压缩包|文件|目录|文件夹|项目|代码|源码)|\b(?:website|webpage|html|css|javascript|typescript|react|vue|frontend|pptx?|powerpoint|slides?|docx?|xlsx?|spreadsheet|pdf|image|video|audio|archive|zip|file|folder|directory|project|repository|repo|workspace|codebase|source code|readme|changelog|license|contributing|makefile|dockerfile)\b/i
const SKILL_RESOURCE_INTENT = /\b(?:skill|template|preset|asset)s?\b|技能|模板|素材/i
// Scripts the intent vocabulary does not read: kana, Hangul, Cyrillic, Greek,
// Arabic, Hebrew, Thai, Devanagari, and Latin with diacritics (es/fr/de/pt…).
// Escaped ranges: a literal Thai or Devanagari mark in a class reads as a
// combining character to the linter (and to some editors).
const UNCOVERED_LANGUAGE_SCRIPT = /[\u3040-\u30ff\uac00-\ud7af\u0400-\u04ff\u0370-\u03ff\u0620-\u06ff\u05d0-\u05ea\u0e01-\u0e5b\u0904-\u097f\u00c0-\u024f]/u
// Romance-language imperatives often carry no diacritic ("Arregla el error en
// app.js"); these common work verbs cover that case without an English clash.
const ROMANCE_WORK_VERB = /\b(?:arregla|corrige|corrija|repara|ejecuta|crea|cree|escribe|modifica|actualiza|elimina|borra|corrigez|r[ée]pare|ex[ée]cute|cr[ée]e|[ée]cris|modifie|supprime|correggi|esegui|scrivi|aggiorna|conserta|crie|escreva|atualize|remova)\b/iu
const UNCOVERED_LANGUAGE_NO_CHANGE = /(?:変更|編集|修正|書き換え)(?:は)?しない|(?:変更|編集)しないで|読むだけ|수정하지\s*마|변경하지\s*마|읽기만|не\s+(?:изменяй|меняй|редактируй)|только\s+чита|nicht\s+(?:ändern|bearbeiten|verändern)|\bno\s+(?:modifiques|cambies|edites)\b|\bne\s+(?:modifie|change)\s+pas\b|\bnon\s+modificare\b|\bnão\s+(?:modifique|altere)\b|\bsolo\s+(?:lee|lectura)\b|\blecture\s+seule\b/iu
const ANY_FILE_TARGET = /(?:^|[\s"'`(])(?:[a-z]:[\\/]|\.\.?[\\/]|\/)?(?:[\p{L}\p{N}_@%+.,()[\]{} -]+[\\/])*[\p{L}\p{N}_@%+-]+\.[a-z0-9]{1,12}(?=$|[\s"'`),.;:!?，。；：！？぀-ヿ가-힯])/iu

/**
 * A request in a language the intent vocabulary cannot read, naming a concrete
 * file. Its verbs are unknown, so whether it is a work order cannot be told from
 * words — but naming a file is strong evidence of one. The edit tools are then
 * offered, as Claude Code always offers them; only the offer changes. Execution
 * still goes through the read-only, directory and approval gates, and the
 * turn's completion policy is not touched.
 */
function uncoveredLanguageFileRequest(text) {
  const prompt = String(text || '')
  if (!ANY_FILE_TARGET.test(prompt)) return false
  // "Read it, don't change it" in those languages keeps the read tier: the
  // offer follows the reader's own boundary even where the vocabulary is thin.
  if (UNCOVERED_LANGUAGE_NO_CHANGE.test(prompt)) return false
  return UNCOVERED_LANGUAGE_SCRIPT.test(prompt) || ROMANCE_WORK_VERB.test(prompt)
}
const ARTIFACT_SOURCE_REFERENCE = /(?:当前|已有|先前|之前).{0,24}(?:产物|文档|文件)|\b(?:current|existing|previous|prior|generated)\b.{0,24}\b(?:artifact|document|file|output)\b/i
const IMAGE_TOOL_INTENT = /(?:图片|图像|照片|插图|配图|背景图|抠图|裁剪|缩放|旋转|水印)|\b(?:image|photo|picture|illustration|background|crop|resize|rotate|png|jpe?g|webp|svg)\b/i
const ARTIFACT_KIND_PRIMARY_GENERATORS = {
  presentation: 'create_pptx',
  document: 'create_docx',
  spreadsheet: 'create_xlsx',
  pdf: 'create_pdf',
  html: 'create_html_app',
  image: 'generate_image',
}
const MCP_INTENT = /(?:模型上下文协议)|\bmcp\b/i
const RUNTIME_PLUGIN_INTENT = /(?:运行时插件|插件工具)|\b(?:runtime plugin|plugin tool)s?\b/i
const CONNECTOR_PROVIDERS = [
  'microsoft_teams', 'google_calendar', 'google_sheets', 'google_drive', 'connected_app',
  'qq_mail', 'salesforce', 'confluence', 'dropbox', 'onedrive', 'todoist', 'zendesk',
  'hubspot', 'airtable', 'clickup', 'gitlab', 'github', 'notion', 'slack', 'discord',
  'linear', 'trello', 'asana', 'monday', 'jira', 'mail',
]
const CONNECTOR_PROVIDER_ALIASES = new Map([
  ['microsoft_teams', ['microsoft teams', 'ms teams', '微软 teams']],
  ['google_calendar', ['google calendar', '谷歌日历']],
  ['google_sheets', ['google sheets', '谷歌表格']],
  ['google_drive', ['google drive', '谷歌云端硬盘', '谷歌云盘']],
  ['connected_app', ['connected app', 'connected apps', '已连接应用', '连接的应用']],
  ['qq_mail', ['qq mail', 'qq email', 'qq 邮箱', 'qq邮箱']],
  ['mail', ['mail', 'email', '邮箱', '邮件']],
])
const REMOTE_MUTATION_INTENT = /(?:^|[\s,\uff0c\u3002\uff1b;!\uff01])(?:(?:please|directly|now|help\s+(?:me\s+)?|\u8bf7|\u76f4\u63a5|\u73b0\u5728|\u7acb\u5373|\u5e2e\u6211|\u7ed9\u6211)\s*){0,3}(?:send|notify|post|publish|email)\b|(?:^|[\s,\uff0c\u3002\uff1b;!\uff01])(?:(?:\u8bf7|\u76f4\u63a5|\u73b0\u5728|\u7acb\u5373|\u5e2e\u6211|\u7ed9\u6211)\s*){0,3}(?:\u53d1\u9001|\u901a\u77e5(?!\s*(?:\u9875\u9762|\u8bbe\u7f6e|\u914d\u7f6e|\u9762\u677f|\u6837\u5f0f|\u7ec4\u4ef6))|\u53d1\u5e03(?=[^\uff0c\u3002\uff1b\r\n]{0,20}(?:\u901a\u77e5|\u6d88\u606f|\u516c\u544a|\u5e16\u5b50|\u5230|\u81f3)))|\b(?:create|update|delete|add)\b[^.!?\r\n]{0,48}\b(?:slack|notion|airtable|jira|salesforce|asana|trello|discord|calendar)\b|(?:slack|notion|airtable|jira|salesforce|asana|trello|discord|\u90ae\u7bb1|\u65e5\u5386)[^\uff0c\u3002\uff1b\r\n]{0,32}(?:\u53d1\u9001|\u53d1\u5e03|\u521b\u5efa|\u65b0\u5efa|\u66f4\u65b0|\u5220\u9664|\u6dfb\u52a0)/i
const GIT_MUTATION_INTENT = /\bgit\s+(?:branch|checkout|switch|commit|push|revert|rollback)\b|\b(?:commit|push)\b|(?:\u63d0\u4ea4|\u63a8\u9001|\u56de\u6eda).{0,12}(?:\u4ee3\u7801|\u4ed3\u5e93|\u5206\u652f|git)|(?:\u5efa\u7acb|\u521b\u5efa|\u65b0\u5efa|\u5207\u6362|\u5207\u5230).{0,8}\u5206\u652f/i
const FILE_REWIND_INTENT = /\b(?:revert|undo|rollback)\b|\brestore\b[^.!?\r\n]{0,40}\b(?:file|change|edit|original|previous|state)\b|(?:\u56de\u6eda|\u64a4\u9500|\u6062\u590d\u539f\u72b6|\u8fd8\u539f(?:\u6587\u4ef6|\u6539\u52a8|\u4fee\u6539|\u66f4\u6539|\u539f\u72b6)?)/i
const BROWSER_EXECUTION_INTENT = /\b(?:use|open|launch)\s+(?:the\s+)?browser\b|\b(?:navigate|visit)\s+(?:to\s+)?(?:https?:\/\/|(?:the\s+)?(?:page|site|website)\b)|\b(?:click|press|select)\s+(?:on\s+)?(?:the\s+)?(?:button|link|tab|menu|element)\b|\b(?:take|capture)\s+(?:a\s+)?screenshot\b|\bbrowser\s+automation\b|(?:\u4f7f\u7528|\u7528|\u6253\u5f00|\u542f\u52a8)\s*\u6d4f\u89c8\u5668|(?:\u8bbf\u95ee|\u8fdb\u5165)(?:\u7f51\u9875|\u7f51\u7ad9|\u7f51\u5740|\u9875\u9762)|(?:\u70b9\u51fb|\u6309\u4e0b|\u9009\u62e9)(?:\u6309\u94ae|\u94fe\u63a5|\u6807\u7b7e|\u83dc\u5355|\u5143\u7d20)|(?:\u7f51\u9875|\u9875\u9762)\u622a\u56fe|\u622a\u56fe(?:\u7f51\u9875|\u9875\u9762)/i
const WEB_LOOKUP_INTENT = /\b(?:search|research)\s+(?:the\s+)?(?:web|internet|online)\b|\blook\s+up\b[^.!?\r\n]{0,48}\bonline\b|\b(?:use|run|do)\s+(?:a\s+)?web\s+search\b|\bweb\s+search\b(?![^.!?\r\n]{0,32}\b(?:page|panel|settings?|configuration|option|feature|button|ui|style)\b)|\b(?:fetch|open|read|inspect|visit)\s+https?:\/\/|(?:\u8054\u7f51\u641c\u7d22|\u7f51\u7edc\u641c\u7d22)(?![^\uff0c\u3002\uff1b\r\n]{0,24}(?:\u9875\u9762|\u9762\u677f|\u8bbe\u7f6e|\u914d\u7f6e|\u9009\u9879|\u529f\u80fd|\u6309\u94ae|\u754c\u9762|\u6837\u5f0f))|(?:\u5728\u7f51\u4e0a|\u5230\u7f51\u4e0a|\u4ece\u7f51\u4e0a|\u5728\u7ebf)(?:\u641c\u7d22|\u67e5\u627e|\u67e5\u8be2|\u68c0\u7d22|\u8c03\u7814)|(?:\u641c\u7d22|\u67e5\u627e|\u67e5\u8be2|\u68c0\u7d22|\u8c03\u7814)(?:\u4e00\u4e0b|\u4e0b)?(?:\u4e92\u8054\u7f51|\u7f51\u7edc|\u7f51\u9875|\u7f51\u4e0a|\u5728\u7ebf)/i

function emitSelectionDecision(onDecision, decision) {
  if (typeof onDecision !== 'function') return
  try {
    onDecision(decision)
  } catch {
    // Selection diagnostics are advisory and must never block a chat turn.
  }
}

function readOnlyBoundaryText(userPrompt) {
  // Printed forms commonly contain local layout instructions such as
  // "Do not write below this line". They constrain where generated content
  // may be placed; they are not a request to keep the entire file read-only.
  // Likewise, a "read-only verifier" describes one validation component in
  // an otherwise mutating workflow. It must not downgrade the whole turn.
  // A separate whole-request boundary such as "do not modify the file" is
  // intentionally left intact and still wins below.
  const text = String(userPrompt || '')
    .replace(LOCAL_LAYOUT_WRITE_BOUNDARY, ' ')
    .replace(SCOPED_READ_ONLY_VERIFIER, ' ')
    .replace(CODE_IMMUTABILITY_CONTRACT, '$1 ')
    .replace(NON_CLAIMING_REPORT_BOUNDARY, ' ')
  // Only remove a complete, narrowly scoped code-contract clause from the
  // routing view, and only alongside an independent implementation order.
  // The original prompt still reaches the model; other prohibitions stay.
  const withoutCodeContracts = text.replace(CODE_INTERFACE_PRESERVATION, '$1 ')
  const withoutValidationContracts = hasSeparateSourceImplementationOrder(withoutCodeContracts)
    ? withoutCodeContracts.replace(VALIDATION_ASSET_PRESERVATION, '$1 ') : withoutCodeContracts
  return hasMutationExecutionIntent(withoutValidationContracts) ? withoutValidationContracts : text
}

export function isExplicitReadOnlyRequest(userPrompt) {
  const promptWithoutLayoutBoundaries = readOnlyBoundaryText(userPrompt)
  if (READ_ONLY_EXPLANATION_QUESTION.test(promptWithoutLayoutBoundaries.trim())) return false
  if (NO_FILE_EDITS_DIRECTIVE.test(promptWithoutLayoutBoundaries)) return true
  if (!EXPLICIT_READ_ONLY.test(promptWithoutLayoutBoundaries)) return false
  if (GLOBAL_READ_ONLY.test(promptWithoutLayoutBoundaries)) return true

  // Only a boundary explicitly scoped to a single source/input/original may
  // coexist with a separate output mutation. Other explicit read-only wording
  // remains a whole-request boundary, even when a proposed fix is discussed.
  if (SCOPED_SOURCE_READ_ONLY_BOUNDARY.test(promptWithoutLayoutBoundaries)
    || SCOPED_CONTENT_PRESERVATION_BOUNDARY.test(promptWithoutLayoutBoundaries)
    || SCOPED_CONTENT_FIDELITY_BOUNDARY.test(promptWithoutLayoutBoundaries)) {
    return !hasMutationExecutionIntent(promptWithoutLayoutBoundaries)
  }
  return true
}

function isReadOnlyRequest(userPrompt) {
  const promptWithoutLayoutBoundaries = readOnlyBoundaryText(userPrompt)
  if (ANALYSIS_ONLY_REQUEST.test(promptWithoutLayoutBoundaries)
    && !hasMutationExecutionIntent(promptWithoutLayoutBoundaries)) return true
  return isExplicitReadOnlyRequest(promptWithoutLayoutBoundaries)
}

export function hasEffectiveReadOnlyBoundary(userPrompt, previousUserPrompt) {
  if (isExplicitReadOnlyRequest(userPrompt)) return true
  // A question about why execution was unavailable is not itself permission to
  // discard the immediately preceding read-only instruction. A later concrete
  // mutation request is evaluated normally and can start a new execution turn.
  return isExecutionCapabilityChallenge(String(userPrompt || '').trim())
    && isExplicitReadOnlyRequest(previousUserPrompt)
}

export function shouldInheritExecutionIntent(userPrompt, previousUserPrompt, { intentMode = 'auto' } = {}) {
  const current = String(userPrompt || '').trim()
  const previous = String(previousUserPrompt || '').trim()
  const revisionRequirement = EXECUTION_REVISION_REQUIREMENT.test(current)
  if (isToolFreeResponseRequest(current) || isToolFreeResponseRequest(previous)) return false
  if (normalizeTurnIntentMode(intentMode) === 'answer') return false
  if (!current || !previous || current.length > 160
    || (!EXECUTION_CONTINUATION.test(current)
      && !EXECUTION_REVISION.test(current)
      && !revisionRequirement
      && !isExecutionCapabilityChallenge(current))) return false
  if (revisionRequirement
    && RESPONSE_ONLY_REQUIREMENT.test(current)
    && !hasMutationExecutionIntent(current)) return false
  // A prior global/read-only instruction remains authoritative. A short reply
  // can confirm an existing user-authored work order, but cannot create one.
  if (isReadOnlyRequest(current) || isReadOnlyRequest(previous)) return false
  return shouldRequireExecution({ intentMode: 'auto', text: previous })
}

function localMutationIntentSource({ userPrompt, previousUserPrompt, intentMode }) {
  const current = String(userPrompt || '').trim()
  const previous = String(previousUserPrompt || '').trim()
  const hasDirectFileMutation = (value) => (
    LOCAL_FILE_TARGET_REFERENCE.test(value) && LOCAL_FILE_MUTATION_DIRECTIVE.test(value)
  )
  if (current && !isExecutionCapabilityChallenge(current)
    && (hasMutationExecutionIntent(current) || hasDirectFileMutation(current))) return current
  if (shouldInheritExecutionIntent(current, previous, { intentMode })
    && (hasMutationExecutionIntent(previous) || hasDirectFileMutation(previous))) return previous
  return ''
}

/**
 * Resolve the deterministic model-visible group for a concrete local change.
 * A null result means the request is either answer-only, an artifact contract,
 * an external mutation, or too ambiguous to narrow safely; callers then keep
 * the already-authorized catalog selected by the upstream context policy.
 */
export function resolveRequiredChatToolNames({
  userPrompt = '',
  previousUserPrompt = '',
  intentMode = 'auto',
  specs = [],
} = {}) {
  if (isToolFreeResponseRequest(userPrompt)) return null
  const source = localMutationIntentSource({ userPrompt, previousUserPrompt, intentMode })
  if (!source || REMOTE_MUTATION_INTENT.test(source)) return null
  if (WEB_LOOKUP_INTENT.test(source)
    && !LOCAL_CONTEXT_REFERENCE.test(source)
    && !LOCAL_FILE_TARGET_REFERENCE.test(source)) return null

  // An artifact-only request needs inspection and the generator, never the writer/shell.
  const artifactOnly = isArtifactOnlyRequest(userPrompt)
  const required = new Set(
    artifactOnly
      ? [...BASE_DISCOVERY_TOOL_NAMES, 'read_file', 'set_deliverables']
      : LOCAL_MUTATION_REQUIRED_TOOL_NAMES,
  )
  if (artifactOnly || /\.(?:pptx?|docx?|pdf|html?)\b/i.test(source)) {
    required.add('inspect_visual_artifact')
  }
  if (GIT_MUTATION_INTENT.test(source)) {
    for (const name of ['git_status', 'git_log', 'git_write', 'git_commit', 'git_push', 'git_rollback']) required.add(name)
  }
  if (FILE_REWIND_INTENT.test(source)) required.add('rewind_files')
  if (BROWSER_EXECUTION_INTENT.test(source)) {
    for (const spec of Array.isArray(specs) ? specs : []) {
      const name = toolName(spec)
      if (name.startsWith('browser_')) required.add(name)
    }
  }
  if (WEB_LOOKUP_INTENT.test(source)) {
    required.add('web_search')
    required.add('fetch_url')
  }
  return required
}

function connectorProviderForTool(name) {
  return CONNECTOR_PROVIDERS.find((provider) => (
    name === provider || name.startsWith(`${provider}_`)
  )) || ''
}

function explicitConnectorProviders(text) {
  const normalized = String(text || '').toLowerCase()
  const providers = new Set()
  for (const provider of CONNECTOR_PROVIDERS) {
    const aliases = CONNECTOR_PROVIDER_ALIASES.get(provider)
      || [provider, provider.replaceAll('_', ' ')]
    if (aliases.some((alias) => normalized.includes(alias))) providers.add(provider)
  }
  return providers
}

function addMatchingNames(target, specs, predicate) {
  for (const spec of specs) {
    const name = toolName(spec)
    if (name && predicate(name, spec)) target.add(name)
  }
}

function specializedControlNames(text) {
  const names = new Set()
  if (/\b(?:agent|subagent|delegate)\b|(?:子代理|委派)/i.test(text)) names.add('Agent')
  if (/\b(?:remember|memory)\b|(?:记住|记忆)/i.test(text)) names.add('remember')
  if (/\b(?:todo|task list|checklist)\b|(?:待办|任务清单)/i.test(text)) names.add('manage_todos')
  if (/\b(?:propose|draft|create|make)\s+(?:a\s+)?(?:plan|roadmap)\b|(?:制定|起草|提出|拟定|做一个)(?:一份|一个)?(?:计划|方案|规划)/i.test(text)) {
    names.add('goal_plan_propose')
  }
  if (/\b(?:wait|sleep until|schedule)\b|(?:等待|定时)/i.test(text)) names.add('sleep_until')
  return names
}

function compactSelectedToolNames({
  stableSpecs,
  userPrompt,
  previousUserPrompt,
  intentMode,
  executionRequired,
  capabilityMode,
  explicitReadOnly,
  requiredNames,
  loopPolicyMode = 'guided',
  historicalToolNames = [],
}) {
  const current = String(userPrompt || '')
  const inherited = shouldInheritExecutionIntent(current, previousUserPrompt, { intentMode })
  const sourceText = `${current}\n${inherited ? previousUserPrompt : ''}`
  // A catalog without search_tools has no safe recovery path for a deferred
  // capability. Preserve that legacy/custom catalog in full rather than
  // stranding the model with tools it cannot discover.
  if (!stableSpecs.some((spec) => toolName(spec) === 'search_tools')) {
    return new Set(stableSpecs.map(toolName))
  }
  const selected = new Set(BASE_DISCOVERY_TOOL_NAMES)
  const connectorProviders = explicitConnectorProviders(sourceText)
  const browserIntent = BROWSER_EXECUTION_INTENT.test(sourceText)
  const webIntent = WEB_LOOKUP_INTENT.test(sourceText)
  const remoteIntent = REMOTE_MUTATION_INTENT.test(sourceText) || connectorProviders.size > 0
  const localContext = LOCAL_CONTEXT_REFERENCE.test(sourceText)
    || (!webIntent && ANY_FILE_TARGET.test(sourceText))
    || LOCAL_FILE_TARGET_REFERENCE.test(sourceText)
  const priorNonGeneratorTools = [...new Set(
    (Array.isArray(historicalToolNames) ? historicalToolNames : [...(historicalToolNames || [])])
      .map((name) => String(name || '').trim())
      .filter((name) => name && !GENERATOR_TOOL_NAMES.has(name)),
  )]
  const hasPriorSessionTools = priorNonGeneratorTools.length > 0
  const lightStableCore = loopPolicyMode === 'light'
    && !explicitReadOnly
    && (!isArtifactOnlyRequest(current) || hasPriorSessionTools)
  const localExecution = !explicitReadOnly && (
    requiredNames !== null
    || (capabilityMode === 'execute' && !remoteIntent && !browserIntent && !webIntent)
    || (executionRequired && !remoteIntent)
    || (!remoteIntent && uncoveredLanguageFileRequest(current))
  )

  if (lightStableCore) {
    for (const name of STABLE_LIGHT_CORE_TOOL_NAMES) selected.add(name)
  } else if (loopPolicyMode === 'light' && explicitReadOnly) {
    for (const name of LOCAL_READ_CORE_TOOL_NAMES) selected.add(name)
    for (const name of ['find_files', 'git_status', 'lsp', 'inspect_visual_artifact', 'fetch_url', 'Agent']) {
      selected.add(name)
    }
  } else if (localExecution) {
    for (const name of requiredNames || LOCAL_MUTATION_REQUIRED_TOOL_NAMES) selected.add(name)
    if (!stableSpecs.some((spec) => toolName(spec) === 'bash_exec')) {
      selected.add('run_command')
    }
  } else if (explicitReadOnly || browserIntent) {
    for (const name of LOCAL_READ_CORE_TOOL_NAMES) selected.add(name)
  } else if (localContext) {
    for (const name of LOCAL_READ_AMBIENT_TOOL_NAMES) selected.add(name)
  }
  if (LOCAL_FILE_TARGET_REFERENCE.test(sourceText)
    || /\.(?:pptx?|docx?|xlsx?|pdf|html?)\b/i.test(sourceText)
    || (localExecution && /\.(?:txt|csv|md|json|xml)\b/i.test(sourceText))
    || IMAGE_TOOL_INTENT.test(sourceText)
    || /(?:网页|网站|页面|幻灯片|演示文稿|文档|表格|工作簿)/i.test(sourceText)) {
    selected.add('set_deliverables')
  }
  if (loopPolicyMode === 'light' && !explicitReadOnly && hasPriorSessionTools) {
    const eligibleSet = new Set(stableSpecs.map(toolName))
    for (const name of priorNonGeneratorTools) {
      if (eligibleSet.has(name)) selected.add(name)
    }
  }
  if (ARTIFACT_SOURCE_REFERENCE.test(sourceText)) selected.add('read_artifact_source')
  const visualArtifactRequested = stableSpecs.some((spec) => ['create_html_app', 'create_pptx', 'create_docx', 'create_pdf'].includes(toolName(spec)))
  if (/\.(?:pptx?|docx?|pdf|html?)\b/i.test(sourceText) || visualArtifactRequested
    || (!explicitReadOnly && localExecution && /\b(?:html|webpage|landing\s*page|svg)\b|(?:网页|单文件\s*html)/iu.test(sourceText))) {
    selected.add('inspect_visual_artifact')
  }
  if (WEB_LOOKUP_INTENT.test(sourceText)) {
    selected.add('web_search')
    selected.add('fetch_url')
  }
  if (browserIntent) {
    addMatchingNames(selected, stableSpecs, (name) => name.startsWith('browser_'))
  }
  if (MCP_INTENT.test(sourceText)) {
    addMatchingNames(selected, stableSpecs, (name) => name.startsWith('mcp__'))
  }
  if (RUNTIME_PLUGIN_INTENT.test(sourceText)) {
    addMatchingNames(selected, stableSpecs, (_name, spec) => Boolean(
      getDynamicToolSpecRegistrationId(spec),
    ))
  }
  addMatchingNames(selected, stableSpecs, (name) => (
    CONNECTOR_TOOL_NAME_SET.has(name)
      && connectorProviders.has(connectorProviderForTool(name))
  ))
  const artifactOnlyTurn = isArtifactOnlyRequest(current)
  const multiFileEdit = localExecution && !artifactOnlyTurn && new Set(sourceText.match(SCRIPT_PATH)).size > 1
  if (multiFileEdit || SYMBOL_LOOKUP_INTENT.test(sourceText)) selected.add('find_symbol')
  if (multiFileEdit) selected.add('manage_todos')
  const artifactRequested = stableSpecs.some((spec) => GENERATOR_TOOL_NAMES.has(toolName(spec)))
  const imageToolIntent = IMAGE_TOOL_INTENT.test(sourceText)
  const requestedKinds = artifactOnlyTurn ? resolveTurnToolPolicy({ prompt: sourceText }).artifactKinds : null
  const primaryArtifactGenerators = requestedKinds?.size
    ? new Set([...requestedKinds].map((kind) => ARTIFACT_KIND_PRIMARY_GENERATORS[kind]).filter(Boolean))
    : null
  const skillResourceNeeded = priorNonGeneratorTools.includes('load_skill')
    || SKILL_RESOURCE_INTENT.test(sourceText)
    || (artifactRequested && !artifactOnlyTurn)
  if (artifactRequested) {
    selected.add('set_deliverables')
    if (!artifactOnlyTurn) selected.add('request_clarification')
  }
  addMatchingNames(selected, stableSpecs, (name) => {
    if (GENERATOR_TOOL_NAMES.has(name)) {
      if (!artifactOnlyTurn || !primaryArtifactGenerators?.size) return true
      return name === 'generate_image'
        ? (imageToolIntent || primaryArtifactGenerators.has('generate_image'))
        : primaryArtifactGenerators.has(name)
    }
    return (skillResourceNeeded && name === 'read_skill_resource')
      || (artifactRequested && (!artifactOnlyTurn || imageToolIntent) && (name === 'image_info' || name === 'image_transform'))
      || (artifactRequested && (!artifactOnlyTurn || ARTIFACT_SOURCE_REFERENCE.test(sourceText)) && name === 'read_artifact_source')
  })
  for (const name of specializedControlNames(sourceText)) selected.add(name)
  return selected
}

/**
 * Whether this request only asks for a generated artifact.
 *
 * `resolveTurnToolPolicy().artifactKinds` is the prompt-level artifact intent
 * table (presentation/document/spreadsheet/pdf/html/image/media/archive), so this
 * reads the same table the rest of the runtime uses instead of carrying a second
 * copy of the vocabulary. It is a Set, so `size` is the test.
 */
// Keep ordinary webpage edits on the filesystem tier. Only an explicit,
// standalone single-file HTML creation order may join the office generators
// on the artifact-only tier.
const SELF_WRITING_ARTIFACT_KINDS = new Set(['presentation', 'document', 'spreadsheet', 'pdf'])
const ARTIFACT_ONLY_CODE_EXCLUSION = /(?:修复|重构|调试|排查|实现|开发|搭建|迁移|升级|补充完善|完善|优化)[^\r\n。！？!?；;]{0,14}(?:代码|组件|接口|函数|模块|项目|工程|仓库|前端|后端|页面|路由|逻辑|算法|bug)|(?:项目|开发|接口|架构|技术|设计|api)\s*文档|(?:表格|数据表格|列表)\s*(?:组件|页面|交互|排序|筛选|分页)|\b(?:refactor|debug|component|bugfix|fix\s+(?:the\s+)?(?:bug|issue|error|code|table|doc)|readme|markdown|docs?\s+in\s+repo)\b/iu

export function isArtifactOnlyRequest(text) {
  if (!text) return false
  const kinds = resolveTurnToolPolicy({ prompt: text }).artifactKinds
  if (!(kinds?.size > 0)) return false
  if ([...kinds].some((kind) => !SELF_WRITING_ARTIFACT_KINDS.has(kind))) {
    if (!kinds.has('html') || classifySingleFileHtmlIntent(text) !== 'create'
      || shouldRequireExecution({ text })) return false
    const delivery = resolveArtifactDeliveryTargets(text)
    if (delivery.localFileTargets.length || delivery.managedArtifactTypes.length !== 1
      || delivery.managedArtifactTypes[0] !== 'html') return false
  }
  // `hasMutationExecutionIntent` is deliberately not used here: it answers "does
  // this request want the agent to do work", which is true for every artifact
  // request. The mixed signal has to be narrower.
  if (CODE_EXECUTION_INTENT.test(text) || ARTIFACT_ONLY_CODE_EXCLUSION.test(text)) return false
  // Naming a concrete file means the request points at something that already
  // exists — "E:\x\gallery.html … 现在还有几个需求" is a change order even when it
  // never says 修改. Editing that file needs the writer, so the tier stays.
  if (LOCAL_FILE_TARGET_REFERENCE.test(text)) return false
  return true
}

/** Classify disclosure and diagnostics; execution permission remains independently gated. */
export function resolveChatCapabilityMode({
  prompt = '',
  userPrompt = prompt,
  previousUserPrompt = '',
  intentMode = 'auto',
  executionRequired = false,
  loopPolicyMode = 'guided',
} = {}) {
  if (isToolFreeResponseRequest(userPrompt)) return 'answer'
  if (isReadOnlyRequest(userPrompt)) return 'answer'
  // Generating an artifact is a creative request, not a request for the shell or
  // the file writers: `create_pptx` writes the deck itself. Without this the
  // intent classifier reads "Create a PowerPoint…" as execute and mounts the
  // whole writer/shell tier — measured 41,163 B of schema (~10.3k tokens) on a
  // turn that uses 24,174 of it. The tier is kept whenever the request also asks
  // for real work ("…then patch README.md", "…with a python script").
  if (isArtifactOnlyRequest(userPrompt)) return 'answer'
  const normalized = normalizeTurnIntentMode(intentMode)
  if (normalized === 'answer') return 'answer'
  if (normalized === 'execute') return 'execute'
  if (executionRequired) return 'execute'
  if (shouldInheritExecutionIntent(userPrompt, previousUserPrompt, { intentMode: normalized })) return 'execute'
  // "Why is there no write tool?" contains the lexical sequence "write ...
  // tool", but it is a capability challenge rather than a fresh code-writing
  // order. It inherits execution only from a real preceding work request via
  // shouldInheritExecutionIntent above.
  if (CODE_EXECUTION_INTENT.test(String(userPrompt || ''))
    && !isExecutionCapabilityChallenge(userPrompt)) return 'execute'
  return shouldRequireExecution({ intentMode: normalized, text: userPrompt, loopPolicyMode }) ? 'execute' : 'answer'
}

/**
 * Return a deterministic, task-focused initial catalog. The complete
 * host-authorized catalog remains available to search_tools as deferred specs;
 * reducing initial schemas never grants execution authority or bypasses
 * approval, workspace, integration, or artifact gates.
 */
export function selectChatToolSpecs({
  prompt = '',
  userPrompt = prompt,
  previousUserPrompt = '',
  specs = [],
  intentMode = 'auto',
  executionRequired = false,
  loopPolicyMode = 'guided',
  historicalToolNames = [],
  onDecision = null,
} = {}) {
  const explicitToolFree = isToolFreeResponseRequest(userPrompt)
  const explicitReadOnly = hasEffectiveReadOnlyBoundary(userPrompt, previousUserPrompt)
  const capabilityMode = resolveChatCapabilityMode({ prompt, userPrompt, previousUserPrompt, intentMode, executionRequired, loopPolicyMode })
  const stableSpecs = stableUniqueSpecs(specs)
  const requiredNames = resolveRequiredChatToolNames({ userPrompt, previousUserPrompt, intentMode, executionRequired, specs: stableSpecs })
  const selectedNames = explicitToolFree ? new Set() : compactSelectedToolNames({
    stableSpecs, userPrompt, previousUserPrompt, intentMode, executionRequired,
    capabilityMode, explicitReadOnly, explicitToolFree, requiredNames, loopPolicyMode, historicalToolNames,
  })
  const selectedSpecs = stableSpecs.filter((spec) => selectedNames.has(toolName(spec)))
  const selectedToolNames = new Set(selectedSpecs.map(toolName))
  const intentToolNames = requiredNames ? [...requiredNames].sort().slice(0, 256) : []
  emitSelectionDecision(onDecision, {
    version: 1,
    capabilityMode,
    explicitReadOnly,
    intentToolNames,
    eligibleToolNames: stableSpecs.map(toolName).filter(Boolean).sort().slice(0, 256),
    selectedToolNames: [...selectedToolNames].sort().slice(0, 256),
    excludedTools: stableSpecs
      .map((spec) => toolName(spec))
      .filter((name) => name && !selectedToolNames.has(name))
      .map((name) => ({ name, stage: 'initial_disclosure',
        reason: explicitToolFree ? 'explicit_tool_free_constraint' : 'deferred_until_requested' }))
      .slice(0, 256),
  })
  return selectedSpecs
}
