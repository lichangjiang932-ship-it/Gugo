import {
  ARTIFACT_TERMS, DIRECT_NEGATION, STRONG_ARTIFACT_FORMAT,
  artifactDenialText, isExistingAssetPlacement,
} from './artifactIntentSupport.js'
import {
  ARTIFACT_FILE_OUTPUT_DENIAL,
  ARTIFACT_SOFTWARE_SUBJECT_AFTER, ARTIFACT_REDO_DISCUSSION,
  artifactMentionsBetween, hasDirectArtifactRedo,
} from './artifactRedoIntent.js'
import { ARTIFACT_OBJECT_TRANSFORMATION, resolveArtifactRevisionMode } from './artifactRevisionMode.js'

// Tables run top to bottom. Only the first matching predicate decides within
// its scope (one filename, one mention, one revision or one output type).
function examples(cases, matches) {
  return { cases, matches }
}

function rules(result, predicates) {
  return Object.entries(predicates).map(([name, predicate]) => ({ name, ...predicate, result }))
}

export function decide(table, context, fallback = false) {
  for (const rule of table) {
    if (rule.matches(context)) return rule.result
  }
  return fallback
}

const NEGATION_AFTER = /^[^，,；;。！？!?\n]{0,10}(?:不要|不用|不需要|禁止|别|无需|不可|不能|do\s+not|don't|dont|never|not\s+needed)/i

function isDeniedOutput(before, after) {
  return DIRECT_NEGATION.test(artifactDenialText(before)) || NEGATION_AFTER.test(artifactDenialText(after))
}

export const MANAGED_ARTIFACT_DENIAL = /(?:不要|别|禁止|不允许|无需|不用|不得)[^。！？!?\n]{0,48}(?:artifact|托管产物|可下载产物|产物卡片)|(?:without|do\s+not|don't|dont|never|must\s+not|no)\s+[^.!?\n]{0,48}(?:managed\s+)?artifact/i

// Mask rejected filenames along with all other references. A basename such
// as "report" in report.pdf must never re-enter as an independent request.
const file = [
  ...rules('ignore', {
    deniedFilename: examples(['G026', 'G027', 'G028', 'G029'], ({ creation, before, after, text }) => creation
      && (isDeniedOutput(before, after) || ARTIFACT_FILE_OUTPUT_DENIAL.test(artifactDenialText(text)))),
  }),
  ...rules('workspace', {
    localPath: examples(['G088'], ({ explicitPath, localContext, source }) => explicitPath || localContext
      || MANAGED_ARTIFACT_DENIAL.test(artifactDenialText(source))),
    renderedImage: examples(['G089'], ({ reference, around }) => reference.type === 'image'
      && /(?:render|verify|preview|screenshot|page[-_ ]?\d+|渲染|验证|预览|截图|逐页)/i.test(around)),
  }),
  ...rules('managed', {
    referencedArtifact: examples(['G090'], ({ explicitManaged }) => explicitManaged),
    newFilename: examples(['G025', 'G030'], ({ creation, mutation }) => creation && !mutation),
  }),
]

const GLOBAL_DENIAL = /(?:没有|没|未)(?:有)?(?:说(?:过)?(?:要)?|让|要求|叫|授权)[^。！？!?\n]{0,24}?(?:生成|制作|创建|输出|导出|变成|转成)|(?:i\s+did(?:\s+not|n't)|without\s+me)\s+(?:ask|request|authoriz|say|tell)[^.!?\n]{0,24}?(?:creat|generat|mak|export)/i
// Short verbs need a complement, a quantity or an edit target. Matching a
// single character anywhere also catches nouns in unrelated follow-ups.
const REVISION_ACTIONS = [
  /修改|编辑|完善|优化|调整|润色|改进|补充|更新|迭代|重写|重来|替换|删除|添加|缩小|放大/,
  /改写|更改|更换|增加|追加|补齐|补全|修复|修正|调节/,
  /[改换删加补调修](?:一?下|[得掉成为到上]|(?:一|两|\d+)?[点些个张段行页句条处])|改改/,
  /^(?:请|直接|继续|帮我|再)*[改换删加补调修][吧。！!]*$/,
  /调[大小高低亮暗粗细宽窄深浅快慢]|[改换删加补调修](?:标题|背景|配色|颜色|字号|字体|内容|布局|按钮|图片)/,
  /\b(?:revise|edit|update|improve|refine|adjust|polish|iterate|rewrite|change|replace|remove|add)\b/i,
  /\b(?:not\s+good\s+enough|try\s+again|continue\s+(?:working|editing|improving))\b/i,
]

function hasRevisionAction(text) {
  return REVISION_ACTIONS.some(pattern => pattern.test(text))
}

function hasArtifactEdit(text) {
  const clauses = text.split(/[，,；;。！？!?\n]/)
  return clauses.some((part, index) => {
    const clause = part.trim()
    if (ARTIFACT_REVISION_CONTEXTUAL_DENIAL.test(clause)) return false
    const feedback = index === clauses.length - 1 && /(?:不足|不对|不好|不够好|不行|没做好|有问题)$/.test(clause)
    if (!feedback && !hasRevisionAction(clause)) return false
    return !artifactMentionsBetween(clause, 0, clause.length).some(({ index, length }) =>
      ARTIFACT_SOFTWARE_SUBJECT_AFTER.test(clause.slice(index + length)))
  })
}

function editExplanation({ text }) {
  if (ARTIFACT_REVISION_EXPLANATION_QUESTION.test(text)) return true
  const question = text.match(/(?:怎么|如何|怎样|为什么|为何)([^，,；;。！？!?\n]*)[?？。]?\s*$/)
  return Boolean(question && hasRevisionAction(question[1]))
}

const ARTIFACT_REVISION_SHORT_DENIAL = /(?:不要|不用|无需|别|禁止|停止|取消)\s*(?:再)?\s*(?:改|换|删|加|补|调|修)(?:一?下|掉|成|为)?/gi

const ARTIFACT_REVISION_DENIAL = /(?:不要|不用|无需|别|禁止|停止|取消)[^，,；;：:。！？!?\n]{0,20}(?:修改|编辑|更新|优化|调整|重做|重制|重新(?:做|制作|生成|创建|设计)|再做|生成|导出)|(?:do\s+not|don't|dont|never|stop|cancel)[^,;:.!?\n]{0,24}(?:revise|edit|update|change|generate|export|redo|remake|rebuild|recreate|regenerate|redesign)/i
const ARTIFACT_REVISION_DISCUSSION = /^(?:(?:我想|我只是想|只是想)?(?:知道|了解|问(?:一下)?)?\s*[,，：:]?\s*(?:为什么|为何|怎么|如何)|请?(?:解释|说明|分析|讨论)|告诉我)[^。！？!?\n]{0,80}|(?:修改|编辑|调整|优化|改|换)[^。！？!?\n]{0,10}(?:是什么|什么意思|含义|原则|方法|逻辑|代码|工具)/i
const ARTIFACT_REVISION_EXPLANATION_QUESTION = /^\s*(?:我(?:只是)?想(?:知道|了解|问(?:一下)?)|只是想(?:知道|了解))[^。！？!?\n]{0,120}(?:怎么|如何|为什么|为何)[^。！？!?\n]*[?？]\s*$/i
// Once a deliverable is immediately adjacent, users often describe only the
// desired visual state instead of repeating an edit verb or filename. Keep
// these cues contextual: the same complaint in an unrelated conversation must
// not unlock artifact mutation tools.
const ARTIFACT_REVISION_CONTEXTUAL_CONTINUE = /^(?:继续|接着|往下做|继续吧|接着做|continue|go\s+on|keep\s+going)[\s。.!！]*$/i
const ARTIFACT_REVISION_CONTEXTUAL_PLACEMENT = /^(?:(?:请|帮我|麻烦(?:你)?|直接|再)?\s*(?:把|将)\s*[^。！？!?；;\n]{1,48}?(?:放|移|挪|置|排列|对齐)(?:到|至|在|于|成)\s*[^。！？!?；;\n]{1,32}|(?:please\s+)?(?:move|place|align|position)\s+[^.!?\n]{1,48}\s+(?:to|on|at|in)\s+[^.!?\n]{1,32})[\s。.!！]*$/i
const ARTIFACT_REVISION_CONTEXTUAL_FEEDBACK = /^(?=[^。！？!?\n]{2,64}[。.!！]*$)(?:(?:这个|这张|这段|这里|页面|网页|背景(?:颜色)?|颜色|人物|图片|图像|按钮|标题|文字|字体|字号|间距|布局|卡片|表格|图表|封面|主视觉|动画|效果|内容)[^。！？!?\n]{0,28}(?:太(?:浅|深|大|小|亮|暗|高|低|宽|窄|快|慢|密|疏)|有点[^。！？!?\n]{1,12}|不够[^。！？!?\n]{1,12}|不好看|难看|不协调|不清楚|看不清|不明显|不对|有问题|不合适)(?:了|啦)?|(?:人物|图片|图像|按钮|标题|文字|字体|字号|间距|布局|卡片|表格|图表|封面|主视觉)[^。！？!?\n]{0,16}(?:(?:再|更)(?:大|小|高|低|宽|窄|亮|暗|粗|细|靠左|靠右|往左|往右|往上|往下|上移|下移)|(?:大|小|高|低|宽|窄|亮|暗|粗|细|居中|左对齐|右对齐|靠左|靠右)(?:一?点|一些)?))[\s。.!！]*$/i
const ARTIFACT_REVISION_CONTEXTUAL_DENIAL = /^(?:不要|别|不用|无需|禁止|停止|取消|先不要|暂时不要|do\s+not|don't|dont|never|stop|cancel)/i
const ARTIFACT_REVISION_CONTEXTUAL_QUESTION = /^(?:是不是|是否|能否|可否|要不要|你觉得|你认为|should\b|could\b|can\b|would\b|is\b|are\b)|[?？]\s*$/i

// These exclusions apply to named format requests and to revisions. Short
// image orders and explicit filenames have their own narrower checks.
const explanation = examples(['G034', 'G035', 'G036'], editExplanation)
const namedOutputDenials = {
  fileDenial: examples(['G016', 'G027', 'G104'], ({ denialText }) => ARTIFACT_FILE_OUTPUT_DENIAL.test(denialText)),
  redoDiscussion: examples(['G099'], ({ text }) => ARTIFACT_REDO_DISCUSSION.test(text)),
}
const namedOutput = rules(false, { editExplanation: explanation, ...namedOutputDenials })

// A correction can deny inheritance globally while leaving another format
// explicitly requested in the same sentence eligible for creation.
const revision = [
  ...rules(false, {
    correction: examples(['G100', 'G126'], ({ text }) => GLOBAL_DENIAL.test(text)),
    ...namedOutputDenials,
    editDenial: examples(['G098', 'G113'], ({ denialText }) => ARTIFACT_REVISION_DENIAL.test(denialText)),
    editDiscussion: examples(['G101', 'G110'], ({ text }) => ARTIFACT_REVISION_DISCUSSION.test(text)),
    editExplanation: explanation,
  }),
  ...rules(true, {
    edit: examples(
      ['G037', 'G038', 'G039', 'G040', 'G042', 'G043', 'G044', 'G045', 'G058', 'G059', 'G060', 'G103'],
      ({ actionText }) => hasArtifactEdit(actionText),
    ),
    redo: examples(['G102'], ({ actionText }) => hasDirectArtifactRedo(actionText)),
    transform: examples(['G096'], ({ actionText }) => ARTIFACT_OBJECT_TRANSFORMATION.test(actionText)),
    placeAsset: examples(['G095'], ({ text }) => isExistingAssetPlacement(text)),
    disposition: examples(['G097'], ({ text }) => resolveArtifactRevisionMode(text) !== 'unspecified'),
  }),
  ...rules(false, {
    missingPrior: examples(['G116'], ({ hasPriorArtifact }) => !hasPriorArtifact),
    contextualDenial: examples(['G041'], ({ text }) => ARTIFACT_REVISION_CONTEXTUAL_DENIAL.test(text)),
    question: examples(['G093', 'G105'], ({ text }) => ARTIFACT_REVISION_CONTEXTUAL_QUESTION.test(text)),
  }),
  ...rules(true, {
    continuation: examples(['G091'], ({ text }) => ARTIFACT_REVISION_CONTEXTUAL_CONTINUE.test(text)),
    placement: examples(['G094'], ({ text }) => ARTIFACT_REVISION_CONTEXTUAL_PLACEMENT.test(text)),
    feedback: examples(['G092'], ({ text }) => ARTIFACT_REVISION_CONTEXTUAL_FEEDBACK.test(text)),
  }),
]

export function requestsRevision(text, hasPriorArtifact) {
  const denialText = artifactDenialText(text)
  const actionText = denialText.replace(ARTIFACT_REVISION_SHORT_DENIAL, ' ')
  return decide(revision, { text, denialText, actionText, hasPriorArtifact })
}

const BEFORE_ACTION = /(?:帮我|请|麻烦|给我|我要|我需要|我想要|希望|来(?:一|个|份|套)?|写|编写|撰写|做|制作|生成|创建|输出|导出|整理成|转换成|转换为|转成|转为|改成|改为|做成|放入|放进|加入|写入|整理到|设计|起草|重做|重制|修改|编辑|更新|优化|润色|make|create|generate|build|produce|export|convert|turn\s+[^。！？!?\n]{0,24}\binto\b|design|draft|prepare|write|revise|edit|update|redesign|give\s+me|i\s+(?:want|need))[^。！？!?\n]{0,32}$/i
const AFTER_ACTION = /^[^，,；;。！？!?\n]{0,12}(?:写|编写|撰写|做|制作|生成|创建|输出|导出|重做|修改|编辑|更新|优化|润色|make|create|generate|export|edit|update)/i
const AUTO_OR_ACCIDENTAL = /(?:自动|随意|擅自|自行|莫名|错误|意外|偷偷|被|乱)[^。！？!?\n]{0,10}(?:生成|制作|创建|输出|导出|变成|转成|generate|create|make|export)[^。！？!?\n]{0,8}$/i
const META_QUESTION = /(?:为什么|为何|怎么会|怎会|如何避免|排查|检查|调查|修复|解决|防止|阻止|关于|提到|讨论|解释|原因|问题|bug|逻辑|代码|工具|why|how\s+did|fix|debug|investigate|prevent|stop|about|discuss)[^。！？!?\n]{0,28}$/i
const CAPABILITY_QUESTION = /(?:能不能|能否|可以不可以|是否可以|会不会|能|可以)[^。！？!?\n]{0,8}(?:生成|制作|创建|导出)[^。！？!?\n]{0,4}$/i
const META_AFTER = /^[^。！？!?\n]{0,12}(?:问题|bug|逻辑|代码|工具|为什么|为何|自动生成|误生成|被生成|乱生成|随意生成|problem|issue|bug|logic|tool)/i
// “请报告真实 exitCode / report the test result” asks the assistant to
// state execution evidence in chat. `报告` / `report` is a verb there, not
// a request for a downloadable Word document. Explicit authoring phrases
// (生成报告 / write a report) remain eligible for DOCX.
const RESULT_REPORT_OBJECT = /^[\s:：]*(?:(?:the\s+)?(?:real|actual|current|final|latest|specific)\s+|(?:真实|实际|当前|最终|最新|具体|本次)\s*)?(?:(?:test|check|verification|execution)\s+|(?:测试|检查|验证|执行)\s*)?(?:exit\s*code|exitcode|stdout|stderr|status|results?|progress|outcome|error|reason|findings?|退出码|结果|状态|进度|错误|异常|原因|结论|输出)/i
const ARTIFACT_PRODUCTION_BEFORE = /(?:写(?:一|1)?份?|做|编写|撰写|制作|生成|创建|导出|整理成|转换成|转换为|转成|转为|改成|改为|做成|放入|放进|加入|写入|整理到|make|create|generate|produce|export|draft|prepare|write|build|convert|turn\s+[^。！？?!\n]{0,24}\binto\b)(?:[^。！？?!\n]{0,24})$/i
const ARTIFACT_INPUT_ACTION_BEFORE = /(?:使用|用|利用|采用|基于|根据|参考|读取|查看|浏览|分析|导入|引用|展示|显示|包含|收录|把|将|来自|从|use|using|with|from|read|inspect|browse|analy[sz]e|reference|based\s+on|import|include|show|display)(?:[^。！？!?；;\n]{0,32})$/i
const ARTIFACT_INPUT_AFTER = /^[^。！？!?；;\n]{0,20}(?:作为|用作|用于|放入|放进|加入|展示在|显示在|写入|整理到|生成|制作|创建|写|编写|撰写|as\s+(?:an?\s+)?(?:input|source|reference)|into|to\s+(?:build|create|write|make)|for\s+(?:a|the)?\s*(?:website|webpage|document|deck|presentation))/i
const ARTIFACT_COMPOUND_MODIFIER_AFTER = /^(?:展示|浏览|查看|画廊|图库|图片墙|管理|检索|搜索|gallery|viewer|browser|catalog|library|list)(?:网站|网页|页面|系统|工具|应用|app|website|webpage|page)?/i
const ARTIFACT_OUTPUT_RELATION_BEFORE = /(?:把|将)[^。！？!?；;\n]{1,48}(?:作为|用作|设为|设置为|设成|当作)[^。！？!?；;\n]{0,12}$/i
// “改为摩天轮，图片就全部竖起来” describes a layout/view mode effect, not an
// image-generation request. The trailing “改为/调成/切到…” mode phrase must
// suppress the adjacent image mention while real creation commands like
// “生成一张人物图片” remain untouched.
const IMAGE_MODE_STATE_BEFORE = /(?:模式|样式|视角|视图|效果|布局|形态|视图模式)(?:改为|设为|调成|改成|换成|变为|设成|切到|切换到|换成|调为)?[^。！？!?\n]{0,20}$/i
const IMAGE_STATE_RESULT_AFTER = /^[^。！？!?\n]{0,16}(?:就|便|会|则|应该|应当)?(?:全部|所有|都|一直|始终|随之)?(?:竖|立|横|转|旋|翻|显示|面向|朝向|正对|面对|排列|围绕|旋转|保持|变为|变成|处于)/i
// “让你调用现有图片” names existing assets as input, not new production.
// A comma or clause boundary can cut a preceding negation, so reuse cues on
// the immediate tail must also suppress the adjacent image mention.
const IMAGE_REUSE_EXISTING_BEFORE = /(?:调用|使用|利用|复用|采用|展示|显示|读取|导入|引用|换用)(?:现有|已有|本地|这些|那些|上传)?(?:的)?(?:图片|图像|照片|素材)?$/i
const ARTIFACT_CREATION_BEFORE = /(?:另外|另行|另外再|并另外|随后|之后|后再|再|重新)?\s*(?:新建|创建|生成|制作|导出|另存为|create|generate|make|produce|export|save\s+as)(?:[^。！？!?\n]{0,24})$/i
const ARTIFACT_CREATION_AFTER = /^[^，,；;。！？!?\n]{0,12}(?:新建|创建|生成|制作|导出|create|generate|make|produce|export)/i

function clauseAroundOccurrence(text, match, splitCorrection = false) {
  const start = Math.max(
    text.lastIndexOf('。', match.index - 1),
    text.lastIndexOf('！', match.index - 1),
    text.lastIndexOf('？', match.index - 1),
    text.lastIndexOf('!', match.index - 1),
    text.lastIndexOf('?', match.index - 1),
    text.lastIndexOf('\n', match.index - 1),
  ) + 1
  const tail = text.slice(match.index + match[0].length)
  const boundary = tail.search(splitCorrection ? /[。！？!?\n]|而是/ : /[。！？!?\n]/)
  const end = boundary < 0 ? text.length : match.index + match[0].length + boundary
  const replacement = splitCorrection ? text.lastIndexOf('而是', match.index) : -1
  return text.slice(replacement >= start ? replacement + 2 : start, end)
}

function mentionsOtherFormat(text, type) {
  return Object.entries(ARTIFACT_TERMS).some(([candidate, matcher]) =>
    candidate !== type && !text.matchAll(matcher).next().done)
}

const material = [
  ...rules(true, {
    existingSource: examples(['G017'], ({ multiple, inputAction, directProduction, before, after }) =>
      !multiple && inputAction && !directProduction && !AFTER_ACTION.test(after)
      && /已有|现有|上传|附件|\b(?:existing|uploaded|attached)\b/i.test(before)),
  }),
  ...rules(false, {
    singleFormat: examples(['G018'], ({ multiple }) => !multiple),
  }),
  ...rules(true, {
    conversionSource: examples(['G022'], ({ after, type }) => {
      const connector = after.match(/^[^。！？!?；;\n]{0,48}?\b(?:to|into|as)\b/i)
      return Boolean(connector && mentionsOtherFormat(after.slice(connector[0].length), type))
    }),
    compoundModifier: examples(['G078'], ({ after }) => ARTIFACT_COMPOUND_MODIFIER_AFTER.test(after)),
    sourceForOutput: examples(['G019', 'G023', 'G107'], ({ directProduction, inputAction, after }) =>
      !directProduction && (inputAction || ARTIFACT_INPUT_AFTER.test(after))),
  }),
]

function artifactMentionIsInputMaterial(text, match, type) {
  // A creation verb before a comma cannot turn "参考已有 PDF" into an output.
  const before = text.slice(Math.max(0, match.index - 72), match.index).split(/[，,；;]/).at(-1)
  const after = text.slice(match.index + match[0].length, match.index + match[0].length + 96)
  const directProduction = ARTIFACT_PRODUCTION_BEFORE.test(before) || ARTIFACT_OUTPUT_RELATION_BEFORE.test(before)
  const inputAction = ARTIFACT_INPUT_ACTION_BEFORE.test(before)
  const multiple = mentionsOtherFormat(clauseAroundOccurrence(text, match), type)
  return decide(material, { type, before, after, multiple, inputAction, directProduction })
}

/**
 * Bind a generic correction such as “I never asked it to generate that” to
 * the closest artifact mention instead of denying every format in the turn.
 * An explicit object in the same comma-delimited clause wins; otherwise the
 * correction refers back to the nearest preceding artifact mention.
 */
const CORRECTION_ACTIONS = [
  new RegExp(GLOBAL_DENIAL.source, 'gi'),
  /(?:不是|并非)[^。！？!?；;\n]{0,28}?(?:生成|创建|制作|画|绘制|产出|输出)/gi,
]

function occurrenceIsDeniedByCorrection(text, match, type) {
  // “而是” starts the replacement request. A denial on the left must not
  // consume a production verb on the right, even if both name the same type.
  const sentence = clauseAroundOccurrence(text, match, true)
  return CORRECTION_ACTIONS.some(pattern => correctionTargetsFormat(sentence, pattern, type))
}

// A short order like “生成一张图” may have no independent format keyword.
// Include its object position when binding a correction to the closest output.
function correctionMentions(text, start, end) {
  const mentions = artifactMentionsBetween(text, start, end)
  for (const pattern of EXPLICIT_IMAGE_CREATION) {
    for (const match of text.slice(0, end).matchAll(pattern)) {
      const index = match.index + match[0].length - 1
      if (index >= start && decide(imageObject, { match }, true)) mentions.push({ type: 'image', index })
    }
  }
  return mentions.sort((a, b) => a.index - b.index)
}

function correctionTargetsFormat(sentence, pattern, type) {
  for (const denial of sentence.matchAll(pattern)) {
    const denialEnd = denial.index + denial[0].length
    const object = sentence.slice(denialEnd).split(/[，,；;]/, 1)[0]
    const explicitObjects = correctionMentions(sentence, denialEnd, denialEnd + object.length)
    if (explicitObjects.length > 0) {
      if (explicitObjects.some((mention) => mention.type === type)) return true
      continue
    }

    const preceding = correctionMentions(sentence, 0, denial.index).at(-1)
    if (preceding?.type === type) return true
  }
  return false
}

// A generic noun qualified by another format ("PDF report", "HTML 文档")
// describes that deliverable. An independent Word mention is evaluated separately.
const otherDocumentFormats = Object.entries(STRONG_ARTIFACT_FORMAT)
  .filter(([type]) => type !== 'docx' && type !== 'image')
  .map(([, format]) => new RegExp('(?:' + format.source + ')' + String.raw`\s*(?:格式(?:的)?|版(?:的)?|format)?\s*$`, 'iu'))

const DIRECT_ORDER = /(?:帮我|请|麻烦|给我|我要|我需要|我想要|make|create|generate|export|give\s+me|i\s+(?:want|need))[^。！？!?\n]{0,24}$/i
const EDIT_ORDER = /(?:修改|编辑|更新|优化|润色|重做|edit|update|revise|redesign)[^。！？!?\n]{0,20}$/i

// Both named formats and short image orders bind denials to the occurrence.
function negated({ before, after }) {
  return isDeniedOutput(before, after)
}

function corrected({ text, match, type }) {
  return occurrenceIsDeniedByCorrection(text, match, type)
}

const mention = [
  ...rules(false, {
    qualifiedDocument: examples(['G005', 'G115'], ({ type, match, before }) => type === 'docx'
      && /^(?:报告|文档|documents?|reports?)$/iu.test(match[0])
      && otherDocumentFormats.some(format => format.test(before))),
    softwareSubject: examples(
      ['G048', 'G049', 'G050', 'G051', 'G052', 'G053', 'G054', 'G055'],
      ({ after }) => ARTIFACT_SOFTWARE_SUBJECT_AFTER.test(after),
    ),
    toolIdentifier: examples(['G061'], ({ before }) => /(?:create|generate)[_-]$/i.test(before)),
    reportResult: examples(['G062'], ({ match, before, after }) => /^(?:报告|report)$/i.test(match[0])
      && RESULT_REPORT_OBJECT.test(after) && !ARTIFACT_PRODUCTION_BEFORE.test(before)),
    negated: examples(
      ['G001', 'G002', 'G003', 'G008', 'G009', 'G010', 'G013', 'G014', 'G122', 'G123', 'G124', 'G125'],
      negated,
    ),
    corrected: examples(['G011', 'G012'], corrected),
    accidental: examples(['G063'], ({ before }) => AUTO_OR_ACCIDENTAL.test(before)),
    capability: examples(['G064'], ({ before }) => CAPABILITY_QUESTION.test(before)),
    inputMaterial: examples(
      ['G020', 'G023', 'G024'],
      ({ text, match, type }) => artifactMentionIsInputMaterial(text, match, type),
    ),
    logoDestination: examples(['G069'], ({ type, before }) => type === 'html'
      && /\b(?:logo|banner|icon|image)\s+for\s+(?:[\w-]+\s+){0,5}$/iu.test(before)),
    imageMode: examples(['G070'], ({ type, before }) => type === 'image' && IMAGE_MODE_STATE_BEFORE.test(before)),
    imageState: examples(['G071'], ({ type, after }) => type === 'image' && IMAGE_STATE_RESULT_AFTER.test(after)),
    imageReuse: examples(['G072'], ({ type, before }) => type === 'image' && IMAGE_REUSE_EXISTING_BEFORE.test(before)),
    diagnostic: examples(['G065'], ({ before }) => META_QUESTION.test(before) && !DIRECT_ORDER.test(before)),
    patchOnly: examples(['G085'], ({ creationOnly, text, match, after }) => creationOnly
      && !ARTIFACT_CREATION_BEFORE.test(text.slice(Math.max(0, match.index - 64), match.index))
      && !ARTIFACT_CREATION_AFTER.test(after)),
  }),
  // An adjacent redo command binds even across feedback ("PPT 有问题，重做一个").
  ...rules(true, {
    namedRedo: examples(['G068'], ({ text, match, type }) => hasDirectArtifactRedo(text, match, type)),
  }),
  ...rules(false, {
    issueDescription: examples(['G066'], ({ before, after }) => META_AFTER.test(after) && !EDIT_ORDER.test(before)),
  }),
  ...rules(true, {
    actionBefore: examples(['G056', 'G057', 'G067', 'G123', 'G124'], ({ before }) => BEFORE_ACTION.test(before)),
    outputRelation: examples(['G077'], ({ before }) => ARTIFACT_OUTPUT_RELATION_BEFORE.test(before)),
    actionAfter: examples(['G106'], ({ after }) => AFTER_ACTION.test(after)),
  }),
]

// A short image order ("生成一张图") can lack a full ARTIFACT_TERMS match.
// Keep its verb and object in one clause, just like a named output file.
const EXPLICIT_IMAGE_CREATION = [
  /(?:生成|创建|制作|设计|画|绘制)\s*(?:一|1)?(?:张|幅|个)?[^，,；;。！？!?\n]{0,16}(?:图片|图像|图|照片|海报|插图|插画|徽标|标志|logo)/gi,
  /(?:generate|create|make|design|draw)\s+(?:an?\s+)?[^,;.!?\n]{0,16}(?:image|picture|photo|poster|illustration|logo|graphic)/gi,
]

const imageObject = rules(false, {
  screenshot: examples(['G073'], ({ match }) => /截图$/u.test(match[0])),
  nonVisualView: examples(['G074'], ({ match }) => /视图$/u.test(match[0]) && !/(?:俯|仰|透|正|侧|后|顶|底|三|轴测)视图$/u.test(match[0])),
})
const imageOrder = [
  ...imageObject,
  ...rules(false, {
    negated: examples(['G008', 'G010', 'G113'], negated),
    corrected: examples(['G011', 'G118', 'G119', 'G120', 'G121', 'G126'], corrected),
  }),
]

function matchesOrder(table, text, pattern, type, { creationOnly = false, fallback = false }) {
  for (const match of text.matchAll(pattern)) {
    const before = text.slice(Math.max(0, match.index - 48), match.index)
    const after = text.slice(match.index + match[0].length, match.index + match[0].length + 32)
    if (decide(table, { text, match, type, before, after, creationOnly }, fallback)) return true
  }
  return false
}

export function allowsNamedOutput(text) {
  return Boolean(text) && decide(namedOutput, { text, denialText: artifactDenialText(text) }, true)
}

export function hasRequestedFormat(text, type, creationOnly = false) {
  const matcher = ARTIFACT_TERMS[type]
  return Boolean(matcher) && matchesOrder(mention, text, matcher, type, { creationOnly })
}

function hasUnnegatedExplicitImageCreation(text) {
  if (ARTIFACT_FILE_OUTPUT_DENIAL.test(artifactDenialText(text))) return false
  return EXPLICIT_IMAGE_CREATION.some(pattern => matchesOrder(imageOrder, text, pattern, 'image', { fallback: true }))
}

// A workspace patch requires a separate creation verb. Other turns can
// establish an output directly through a skill or a single-file page order.
const format = [
  ...rules(true, {
    primarySkill: examples(['G006', 'G007'], ({ creationOnly, skillType, type }) => !creationOnly && type === skillType),
  }),
  ...rules(false, {
    responseOnly: examples(
      ['G084'],
      ({ type, singleFileHtmlIntent }) => type === 'html' && singleFileHtmlIntent === 'response',
    ),
  }),
  ...rules(true, {
    pageOrder: examples(['G055', 'G083'], ({ type, creationOnly, singleFileHtmlIntent }) =>
      type === 'html' && !creationOnly && singleFileHtmlIntent === 'create'),
    explicitFormat: examples(['G086', 'G103', 'G117'], ({ text, type, creationOnly, namedOutputAllowed }) =>
      namedOutputAllowed && hasRequestedFormat(text, type, creationOnly)),
    shortImage: examples(['G075', 'G076', 'G122', 'G125'], ({ text, type, creationOnly, skillType }) =>
      type === 'image' && (creationOnly || !skillType) && hasUnnegatedExplicitImageCreation(text)),
  }),
]

// A slash artifact skill is a delivery contract, not merely another keyword.
// Keep it on its own generator unless the prompt clearly asks for an
// additional *file format*. This prevents content phrases such as
// "/webpage ... quarterly report" from silently turning one webpage into both
// HTML and DOCX, while still allowing "/webpage ... and a Word document".
export const ADDITIONAL_FORMAT_CUES = [
  /分别|同时|另外|另加|以及|并且|再(?:生成|创建|制作|导出)|各(?:生成|创建|制作|导出)?(?:一|1)份/,
  /\b(?:also|and|plus|both|too|as\s+well\s+as|along\s+with|additionally|separately)\b/i,
]

const companion = [
  ...rules(true, {
    additionalFormat: examples(
      ['G003', 'G004', 'G007', 'G082', 'G107'],
      ({ multiple, text, type }) => multiple && STRONG_ARTIFACT_FORMAT[type].test(text),
    ),
  }),
  ...rules(false, {
    skillContent: examples(['G006', 'G079', 'G111'], ({ skillType }) => Boolean(skillType)),
    deckContent: examples(['G080', 'G081'], ({ type, requested }) => type === 'docx' && requested.has('pptx')),
  }),
]

// A complete image set read from a named directory is input material for the
// requested website/document, even when the user naturally calls it an
// “image website”. Only an independent “also create a new image” clause may
// unlock generate_image in that situation.
const EXISTING_IMAGE_COLLECTION_INPUT = /(?:(?:读取|扫描|遍历|使用|展示|收录|来自|从|read|scan|browse|use|show|include|from|目录|文件夹|folder|directory)[\s\S]{0,96}(?:全部|所有|每(?:一|个|张)|all|every|each)[\s\S]{0,40}(?:jpe?g|png|webp|图片|图像|照片|images?|photos?|pictures?)|(?:全部|所有|每(?:一|个|张)|all|every|each)[\s\S]{0,40}(?:jpe?g|png|webp|图片|图像|照片|images?|photos?|pictures?)[\s\S]{0,96}(?:读取|扫描|遍历|使用|展示|收录|目录|文件夹|read|scan|browse|use|show|include|folder|directory))/i
const EXISTING_IMAGE_SET_CONTEXT = /(?:(?:已有|现有|本地|上传(?:的)?|附件(?:中|里|的)?|existing|local|uploaded|attached)[^。！？!?；;\n]{0,32}(?:jpe?g|png|webp|图片|图像|照片|images?|photos?|pictures?)|(?:目录|文件夹|路径|盘|地方|位置|folder|directory|path|drive|location)[^。！？!?；;\n]{0,32}(?:有(?:很多|许多|大量|一批)?|包含|存放|放着|contains?|has|with)[^。！？!?；;\n]{0,32}(?:jpe?g|png|webp|图片|图像|照片|images?|photos?|pictures?)|(?:有很多|有许多|有大量|有一批|many|multiple|a\s+collection\s+of)[^。！？!?；;\n]{0,24}(?:jpe?g|png|webp|图片|图像|照片|images?|photos?|pictures?))/i
const EXISTING_IMAGE_REUSE_CONTEXT = /(?:(?:用|使用|利用|读取|扫描|遍历|展示|显示|收录|包含|引用|导入|调用|use|using|read|scan|browse|show|display|include|reference|import)[^。！？!?；;\n]{0,40}(?:(?:这些|那些|上述|其中|已有|现有|本地|上传(?:的)?|附件(?:中|里|的)?|these|those|existing|local|uploaded|attached)[^。！？!?；;\n]{0,16})?(?:jpe?g|png|webp|图片|图像|照片|images?|photos?|pictures?)|(?:确保|保证|make\s+sure|ensure)[^。！？!?；;\n]{0,64}(?:全部|所有|每(?:一|个|张)|所有内容|all|every|each|everything)[^。！？!?；;\n]{0,32}(?:被?使用|展示|显示|收录|包含|use|used|show|shown|display|include|included))/i
export const ADDITIONAL_IMAGE_PRODUCTION = /(?:(?:另外|另行|同时|还要|并且|以及|再)\s*(?:请|帮我|麻烦)?\s*(?:生成|创建|制作|画|绘制)|(?:also|additionally|separately)\s+(?:generate|create|make|draw))[^。！？!?\n]{0,32}(?:图|图片|图像|照片|海报|插图|image|photo|picture|poster|illustration)/i

const image = [
  ...rules(true, {
    independentImage: examples(
      ['G015', 'G024', 'G112', 'G114'],
      ({ skillType, additionalImage }) => Boolean(skillType || additionalImage),
    ),
  }),
  ...rules(false, {
    placedImage: examples(['G095'], ({ placement }) => placement),
    collection: examples(['G108'], ({ hasDocument, text }) => hasDocument && EXISTING_IMAGE_COLLECTION_INPUT.test(text)),
    existingImages: examples(['G109'], ({ hasDocument, text }) => hasDocument
      && EXISTING_IMAGE_SET_CONTEXT.test(text) && EXISTING_IMAGE_REUSE_CONTEXT.test(text)),
    pageIllustration: examples(['G078'], ({ singleFileHtmlIntent }) => singleFileHtmlIntent === 'create'),
  }),
]

const inherit = [
  ...rules(false, {
    sourceImage: examples(
      ['G095'],
      ({ type, placement, additionalImage }) => type === 'image' && placement && !additionalImage,
    ),
  }),
  ...rules(true, {
    existingContainer: examples(['G095'], ({ placement }) => placement),
    implicitRevision: examples(['G037', 'G058', 'G059', 'G091'], ({ implicit }) => implicit),
  }),
]

export const artifactIntentRules = {
  file, namedOutput, revision, material, mention, imageOrder, format, companion, image, inherit,
}
