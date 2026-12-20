// Single-file HTML intent classification, extracted from artifactIntent.js.
// Separates "draw a single-page HTML deliverable" from questions, examples,
// and read-only or discussion-only requests.
import {
  artifactInstructionText,
  isExplicitCodeSnippetRequest,
  stripRemoteUrlReferences,
  DIRECT_NEGATION,
  artifactDenialText,
  STRONG_ARTIFACT_FORMAT,
} from './artifactIntentSupport.js'
import { ARTIFACT_FILE_OUTPUT_DENIAL } from './artifactRedoIntent.js'
import { isToolFreeResponseRequest } from './toolFreeResponseIntent.js'

const SINGLE_FILE_HTML_TARGET = /(?<container>(?:在|放[在到])\s*(?:同一|一|1|单)\s*个\s*html\b\s*(?:(?:文件|页面)\s*)?(?:里(?:面)?|内|中)|\b(?:in|into|as)\s+(?:an?|one|(?:a\s+)?(?:single|standalone|self-contained))\s+html\s+file\b)|单(?:一)?文件(?:的)?\s*html\b|(?:一个|一份)\s*html\b\s*文件|\b(?:single[- ]file\s+html|(?:a\s+)?(?:one|single|standalone|self-contained)\s+html\s+file)\b/iu
const SINGLE_HTML_OUTPUT_PREFIX = /(?:做成|写成|交付为|保存为|导出为|创建|制作|生成|构建|设计|编写|做|写)\s*(?:一个|一份)?\s*$|\b(?:create|make|build|generate|design|write|deliver)\s+(?:an?\s+)?$/iu
const SINGLE_HTML_ORDER_PREFIX = /^(?:(?:请|帮我|给我|麻烦(?:你)?|直接)\s*|(?:please|help\s+me)\s+){0,4}/iu
const CHINESE_WEBPAGE_ORDER = /^(?:为(?!什么|何|啥)[^，,。！？!?；;\r\n]{1,32}?)?(?:(?:用|使用)\s*(?:svg|canvas|html5?)\s*)?(?:画(?:出)?|绘制|(?:制作|创建|生成|设计|编写|写|做)\s*(?:一个|一份|个|一张))[^，,。！？!?；;\r\n]{0,120}?(?:网页|网站|html\s*页面)(?=\s*(?:[，,。！!.；;\r\n]|用于|用来|来?(?:展示|介绍|宣传|推广|呈现|分享|销售)|$))/iu
const CHINESE_WEBPAGE_PURPOSE = /^\s*[，,]?\s*(?:用于|用来|来?(?:展示|介绍|宣传|推广|呈现|分享|销售))[^，,。！？!?；;\r\n]{1,80}[。！.!]*$/u
// Stop modifiers at a preposition so "a logo for my website" stays a logo request.
const ENGLISH_WEBPAGE_ORDER = /^(?:create|make|build|design|write|draw|generate)\s+an?\s+(?:(?!(?:for|of|on|from|in|to|with|and|about)\b)[\p{L}\p{N}-]+\s+){0,6}?(?:web\s*page|website|landing\s+page)(?:\s+(?:for|about|with|to\s+(?:showcase|display|promote|present))\s+[^,。.!?；;\r\n]{1,100})?(?=\s*(?:[,。!.；;\r\n]|$))/iu
const WEBPAGE_ADDITIONAL_WORK = /(?:运行|执行|修改|编辑|保存到|写入|部署|发布到|然后|并且|同时|[&|]|(?:并|再)(?!展示|介绍|分享|推广))|\b(?:then|also|run|execute|edit|update|save|deploy|install|and\s+(?:create|make|build|write|generate|export|start|fix|patch|change|test|check|open|read|commit|push|publish|upload|send|delete))\b/iu

const SINGLE_HTML_CREATION_LEAD = /^(?:(?:(?:用|使用)\s*svg\s*)?(?:画|绘制|制作|创建|生成|设计|构建|编写|做(?:成|一个)|写(?:成|一个))|(?:draw|illustrate|create|make|build|generate|design|write)\b)/iu
const SINGLE_HTML_DISCUSSION_LEAD = /^(?:我(?:只是)?想(?:知道|了解|问)|(?:只|仅)?(?:解释|说明|告诉我|教我|讲解|分析)|为什么|如何|怎么|怎样|能否|是否|(?:can\s+you\s+)?(?:explain|describe|teach|tell\s+me|show\s+me\s+how)\b|(?:how|why|what)\b)/iu
const SINGLE_HTML_REPLY_ONLY = /(?:^|[，,。.!！；;\r\n])\s*(?:(?:请|本轮|本次|please\b)\s*)*(?:只读|(?:只|仅)(?:查看|分析|(?:在聊天里)?(?:贴(?:出)?|给(?:出)?|回(?:答|复)|输出|提供)\s*(?:(?:完整|html)\s*)*(?:代码|源码))|(?:read[- ]only|no[- ]write)\b|(?:just|only)\s+(?:paste|show|provide|return|reply\s+with)\b[^.!?;\r\n]{0,24}\b(?:code|source)\b)/iu
const SINGLE_HTML_WRITE_DENIAL = /(?:不要|别|禁止|不用|无需|不得|不)\s*(?:落盘|(?:写(?:入)?|保存|修改|编辑|改动)\s*(?:(?:任何|本地|html)\s*)*(?:文件|产物|到(?:磁盘|硬盘)|(?=[，,。.!！；;\r\n]|$)))|\b(?:do\s+not|don['’]t|never|without)\s+(?:writ(?:e|ing)|sav(?:e|ing)|modify(?:ing)?|edit(?:ing)?)\s+(?:(?:any|a|the|html)\s+)*(?:files?\b|artifacts?\b|to\s+disk\b)/iu

// Keep a standalone drawing order separate from a mixed order that also
// requests project edits or a build command after the page description.
export function isDirectWebpageOrder(text) {
  const order = String(text || '').trim().replace(SINGLE_HTML_ORDER_PREFIX, '')
  const chinese = CHINESE_WEBPAGE_ORDER.exec(order)
  const match = chinese || ENGLISH_WEBPAGE_ORDER.exec(order)
  if (!match || WEBPAGE_ADDITIONAL_WORK.test(order)) return false
  const suffix = order.slice(match[0].length)
  return /^[.!。！\s]*$/u.test(suffix) || Boolean(chinese && CHINESE_WEBPAGE_PURPOSE.test(suffix))
}

// An anonymous single-file HTML container is an output only when it belongs
// to a direct creation order, not to an example or a question about HTML.
export function classifySingleFileHtmlIntent(prompt = '', { intentMode = 'auto', readOnly = false } = {}) {
  const text = stripRemoteUrlReferences(artifactInstructionText(prompt)).trim()
  const order = text.replace(SINGLE_HTML_ORDER_PREFIX, '')
  const pageOrder = CHINESE_WEBPAGE_ORDER.exec(order) || ENGLISH_WEBPAGE_ORDER.exec(order)
  if (STRONG_ARTIFACT_FORMAT.html.test(order)) {
    if (SINGLE_HTML_REPLY_ONLY.test(text)) return 'response'
    const question = SINGLE_HTML_DISCUSSION_LEAD.test(order) || /^(?:为何|为啥)/u.test(order)
      || (/[?？]$/u.test(order) && SINGLE_HTML_CREATION_LEAD.test(order))
    if (question && !/(?:[。!！；;\r\n]|\.(?=\s))\s*\S/u.test(order)) return 'response'
  }
  if (!pageOrder && !SINGLE_FILE_HTML_TARGET.test(text)) return null
  if (readOnly || String(intentMode).trim().toLowerCase() === 'answer'
    || SINGLE_HTML_DISCUSSION_LEAD.test(order) || SINGLE_HTML_REPLY_ONLY.test(text)
    || SINGLE_HTML_WRITE_DENIAL.test(artifactDenialText(text)) || ARTIFACT_FILE_OUTPUT_DENIAL.test(artifactDenialText(text))
    || isToolFreeResponseRequest(text)
    || isExplicitCodeSnippetRequest(text)) return 'response'

  if (pageOrder && !DIRECT_NEGATION.test(artifactDenialText(pageOrder[0]))) return 'create'
  const firstSentence = order.split(/[。！？!?；;\r\n]|\.(?=\s|$)/u, 1)[0]
  const target = SINGLE_FILE_HTML_TARGET.exec(firstSentence)
  if (!target) return null
  const before = firstSentence.slice(Math.max(0, target.index - 48), target.index)
  if (DIRECT_NEGATION.test(artifactDenialText(before))) return 'response'
  if (target.index === 0) {
    const after = firstSentence.slice(target[0].length).replace(/^[\s，,:：]+/u, '')
    return SINGLE_HTML_CREATION_LEAD.test(after) ? 'create' : null
  }
  return SINGLE_HTML_CREATION_LEAD.test(firstSentence)
    && (target.groups.container || SINGLE_HTML_OUTPUT_PREFIX.test(before)) ? 'create' : null
}
