import {
  ARTIFACT_DELIVERY_TARGETS,
  ARTIFACT_TERMS,
  artifactInstructionText,
  extractFileTargetReferences,
  filenameEquals,
  intentTypes,
  isExistingAssetPlacement,
  isExplicitCodeSnippetRequest,
  parseArtifactSkillId,
  resolveArtifactToolForSkillId,
  SKILL_PREFIX,
  stripRemoteUrlReferences,
  typeForArtifactTool,
} from './artifactIntentSupport.js'
import {
  ARTIFACT_FILE_OUTPUT_DENIAL, ARTIFACT_REDO_VERB,
  ARTIFACT_SOFTWARE_SUBJECT_AFTER, ARTIFACT_REDO_DISCUSSION,
  artifactMentionsBetween, hasDirectArtifactRedo,
} from './artifactRedoIntent.js'
import { isToolFreeResponseRequest } from './toolFreeResponseIntent.js'
import {
  ARTIFACT_FILENAME_PRESERVATION,
  ARTIFACT_OBJECT_TRANSFORMATION,
  resolveArtifactRevisionMode,
} from './artifactRevisionMode.js'
export { resolveArtifactRevisionMode } from './artifactRevisionMode.js'

export {
  PPT_SKILL_ID_ALIASES,
  canonicalizeSkillId,
  isExplicitCodeSnippetRequest,
  isPdfToImageConversionRequest,
  stripRemoteUrlReferences,
} from './artifactIntentSupport.js'

export { ARTIFACT_DELIVERY_TARGETS, parseArtifactSkillId, resolveArtifactToolForSkillId }

const BEFORE_ACTION = /(?:帮我|请|麻烦|给我|我要|我需要|我想要|希望|来(?:一|个|份|套)?|写|编写|撰写|做|制作|生成|创建|输出|导出|整理成|转换成|转换为|转成|转为|改成|改为|做成|放入|放进|加入|写入|整理到|设计|起草|重做|重制|修改|编辑|更新|优化|润色|make|create|generate|build|produce|export|convert|turn\s+[^。！？!?\n]{0,24}\binto\b|design|draft|prepare|write|revise|edit|update|redesign|give\s+me|i\s+(?:want|need))[^。！？!?\n]{0,32}$/i
const AFTER_ACTION = /^[^，,；;。！？!?\n]{0,12}(?:写|编写|撰写|做|制作|生成|创建|输出|导出|重做|修改|编辑|更新|优化|润色|make|create|generate|export|edit|update)/i
const DIRECT_NEGATION = /(?:不要|不再|别再?|禁止|避免|无需|不用|不需要|不可|不能|不应|不想要|勿|拒绝|防止|阻止|确保不会|没有要求|没要求|没有让|没让|没有叫你|没叫你|未要求|不是(?:让|要|要求|叫|需要|用来|来|想|打算|为了|指)|并非(?:让|要|要求|叫|需要)?|(?:没有|没|未)(?:有)?说(?:过)?(?:要)?|without|do\s+not|don't|dont|never|avoid|prevent|stop|must\s+not|should\s+not|no\s+need\s+to)[^，,；;。！？!?\n]{0,28}$/i
const AUTO_OR_ACCIDENTAL = /(?:自动|随意|擅自|自行|莫名|错误|意外|偷偷|被|乱)[^。！？!?\n]{0,10}(?:生成|制作|创建|输出|导出|变成|转成|generate|create|make|export)[^。！？!?\n]{0,8}$/i
const META_QUESTION = /(?:为什么|为何|怎么会|怎会|如何避免|排查|检查|调查|修复|解决|防止|阻止|关于|提到|讨论|解释|原因|问题|bug|逻辑|代码|工具|why|how\s+did|fix|debug|investigate|prevent|stop|about|discuss)[^。！？!?\n]{0,28}$/i
const CAPABILITY_QUESTION = /(?:能不能|能否|可以不可以|是否可以|会不会|能|可以)[^。！？!?\n]{0,8}(?:生成|制作|创建|导出)[^。！？!?\n]{0,4}$/i
const NEGATION_AFTER = /^[^，,；;。！？!?\n]{0,10}(?:不要|不用|不需要|禁止|别|无需|不可|不能|do\s+not|don't|dont|never|not\s+needed)/i
const META_AFTER = /^[^。！？!?\n]{0,12}(?:问题|bug|逻辑|代码|工具|为什么|为何|自动生成|误生成|被生成|乱生成|随意生成|problem|issue|bug|logic|tool)/i
const GLOBAL_DENIAL = /(?:没有|没|未)(?:有)?(?:说(?:过)?(?:要)?|让|要求|叫|授权)[^。！？!?\n]{0,24}(?:生成|制作|创建|输出|导出|变成|转成)|(?:i\s+did(?:\s+not|n't)|without\s+me)\s+(?:ask|request|authoriz|say|tell)[^.!?\n]{0,24}(?:creat|generat|mak|export)/i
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
// A slash artifact skill is a delivery contract, not merely another keyword.
// Keep it on its own generator unless the prompt clearly asks for an
// additional *file format*. This prevents content phrases such as
// "/webpage ... quarterly report" from silently turning one webpage into both
// HTML and DOCX, while still allowing "/webpage ... and a Word document".
const ADDITIONAL_ARTIFACT_CUE = /(?:\b(?:also|and|plus|both|too|as\s+well\s+as|along\s+with|additionally|separately)\b|\u540c\u65f6|\u53e6\u5916|\u53e6\u52a0|\u4ee5\u53ca|\u5e76\u4e14|\u518d(?:\u751f\u6210|\u521b\u5efa|\u5236\u4f5c|\u5bfc\u51fa)|\u5404(?:\u751f\u6210|\u521b\u5efa|\u5236\u4f5c|\u5bfc\u51fa)?(?:\u4e00|1)\u4efd)/i
const STRONG_ARTIFACT_FORMAT = Object.freeze({
  pptx: /\bpptx?\b|\.pptx?\b|power\s*point|slide\s*deck|\bpresentation\b|\bdeck\b|\u5e7b\u706f\u7247|\u6f14\u793a\u6587\u7a3f|\u8bfe\u4ef6/i,
  docx: /\bdocx?\b|\.docx?\b|\bword\b|word\s*document|\u0057\u006f\u0072\u0064\s*\u6587\u6863|\u6587\u6863/i,
  xlsx: /\bxlsx?\b|\.xlsx?\b|\bexcel\b|spread\s*sheet|\bworkbook\b|\u5de5\u4f5c\u7c3f|\u7535\u5b50\u8868\u683c/i,
  html: /\bhtml?\b|\.html?\b|\bweb\s*page\b|\bwebsite\b|\blanding\s*page\b|\u7f51\u9875|\u7f51\u7ad9|\u843d\u5730\u9875/i,
  pdf: /\bpdf\b|\.pdf\b|\u4fbf\u643a\u5f0f\u6587\u6863/i,
  image: /\bimages?\b|\bpictures?\b|\bphotos?\b|\billustrations?\b|\bposters?\b|\u56fe\u7247|\u56fe\u50cf|\u63d2\u56fe|\u914d\u56fe|\u6d77\u62a5|\u5c01\u9762\u56fe/i,
})

// A terse follow-up such as “这里不足，修改一下” intentionally omits the
// file format because the immediately preceding deliverable is the subject.
// This is deliberately action-oriented: merely discussing or asking about an
// older file must not keep artifact generators enabled forever.
const ARTIFACT_REVISION_ACTION = /(?:继续(?:修改|编辑|完善|优化|调整|润色|改进|补充|更新|迭代)|(?:请|帮我|麻烦)?(?:把|将)?(?:它|这个|这里|刚才的|上一个|上一版|该(?:文件|页面|文档|表格|演示|幻灯片))?[^。！？!?\n]{0,24}(?:修改|编辑|完善|优化|调整|润色|改进|补充|更新|迭代|重做|重制|重写|重来|替换|换成|改成|改(?:一?下|改)?|换(?:一?下|个)?|删(?:一?下|掉)?|删除|添加|加(?:一?下|上)?|补(?:一?下|上)?|缩小|放大)|(?:再|重新|继续|请|帮我|麻烦)?(?:改|换|删|加|补|调|修)(?:一?下|改|个|掉|成|为)?[^。！？!?\n]{0,24}|(?:这里|这版|上一版|刚才的)?[^。！？!?\n]{0,24}(?:不足|不对|不好|不够好|不行|没做好|有问题)(?:[^。！？!?\n]{0,20}(?:改|修|调整|优化|完善)|$)|(?:revise|edit|update|improve|refine|adjust|polish|iterate|redo|redesign|rewrite|change|replace|remove|add|not\s+good\s+enough|try\s+again|continue\s+(?:working|editing|improving))\b)/i
// A complete image set read from a named directory is input material for the
// requested website/document, even when the user naturally calls it an
// “image website”. Only an independent “also create a new image” clause may
// unlock generate_image in that situation.
const EXISTING_IMAGE_COLLECTION_INPUT = /(?:(?:读取|扫描|遍历|使用|展示|收录|来自|从|read|scan|browse|use|show|include|from|目录|文件夹|folder|directory)[\s\S]{0,96}(?:全部|所有|每(?:一|个|张)|all|every|each)[\s\S]{0,40}(?:jpe?g|png|webp|图片|图像|照片|images?|photos?|pictures?)|(?:全部|所有|每(?:一|个|张)|all|every|each)[\s\S]{0,40}(?:jpe?g|png|webp|图片|图像|照片|images?|photos?|pictures?)[\s\S]{0,96}(?:读取|扫描|遍历|使用|展示|收录|目录|文件夹|read|scan|browse|use|show|include|folder|directory))/i
const EXISTING_IMAGE_SET_CONTEXT = /(?:(?:已有|现有|本地|上传(?:的)?|附件(?:中|里|的)?|existing|local|uploaded|attached)[^。！？!?；;\n]{0,32}(?:jpe?g|png|webp|图片|图像|照片|images?|photos?|pictures?)|(?:目录|文件夹|路径|盘|地方|位置|folder|directory|path|drive|location)[^。！？!?；;\n]{0,32}(?:有(?:很多|许多|大量|一批)?|包含|存放|放着|contains?|has|with)[^。！？!?；;\n]{0,32}(?:jpe?g|png|webp|图片|图像|照片|images?|photos?|pictures?)|(?:有很多|有许多|有大量|有一批|many|multiple|a\s+collection\s+of)[^。！？!?；;\n]{0,24}(?:jpe?g|png|webp|图片|图像|照片|images?|photos?|pictures?))/i
const EXISTING_IMAGE_REUSE_CONTEXT = /(?:(?:用|使用|利用|读取|扫描|遍历|展示|显示|收录|包含|引用|导入|调用|use|using|read|scan|browse|show|display|include|reference|import)[^。！？!?；;\n]{0,40}(?:(?:这些|那些|上述|其中|已有|现有|本地|上传(?:的)?|附件(?:中|里|的)?|these|those|existing|local|uploaded|attached)[^。！？!?；;\n]{0,16})?(?:jpe?g|png|webp|图片|图像|照片|images?|photos?|pictures?)|(?:确保|保证|make\s+sure|ensure)[^。！？!?；;\n]{0,64}(?:全部|所有|每(?:一|个|张)|所有内容|all|every|each|everything)[^。！？!?；;\n]{0,32}(?:被?使用|展示|显示|收录|包含|use|used|show|shown|display|include|included))/i
const ADDITIONAL_IMAGE_PRODUCTION = /(?:(?:另外|另行|同时|还要|并且|以及|再)\s*(?:请|帮我|麻烦)?\s*(?:生成|创建|制作|画|绘制)|(?:also|additionally|separately)\s+(?:generate|create|make|draw))[^。！？!?\n]{0,32}(?:图|图片|图像|照片|海报|插图|image|photo|picture|poster|illustration)/i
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
// A clause-level denial such as “不是让你生成图片” or “并非要生成图片” must
// suppress every artifact mention in that sentence, even when a comma or other
// clause separators sit between the denial and the generation verb.
const ARTIFACT_CREATION_DENIAL_CLAUSE = /(?:不是|并非|没有|没|未)(?:让|要|要求|叫|需要|打算|想要)?[^。！？!?；;\n]{0,28}(?:生成|创建|制作|画|绘制|产出|输出)/i
const EXPLICIT_IMAGE_CREATION = /(?:(?:生成|创建|制作|设计|画|绘制)\s*(?:一|1)?(?:张|幅|个)?[^。！？!?\n]{0,16}(?:图|图片|图像|照片|海报|插图|插画|徽标|标志|logo)|(?:generate|create|make|design|draw)\s+(?:an?\s+)?[^.!?\n]{0,16}(?:image|picture|photo|poster|illustration|logo|graphic))/i

function hasUnnegatedExplicitImageCreation(prompt = '') {
  const text = artifactInstructionText(prompt)
  const matcher = new RegExp(EXPLICIT_IMAGE_CREATION.source, 'gi')
  for (const match of text.matchAll(matcher)) {
    // Database/UI views are not illustrations; genuine visual views remain valid.
    if (/截图$/u.test(match[0])) continue
    if (/视图$/u.test(match[0]) && !/(?:俯|仰|透|正|侧|后|顶|底|三|轴测)视图$/u.test(match[0])) continue
    const before = text.slice(Math.max(0, match.index - 32), match.index)
    if (!DIRECT_NEGATION.test(before)) return true
  }
  return false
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
// Object-first follow-ups name an already established artifact through a
// pronoun or current-page noun. In a continuation turn they mean "change the
// same thing", not "create a sibling copy". Keep image/source conversions
// out of this cue by restricting the subject to the current artifact itself.
const WORKSPACE_FILE_CUE = /(?:本地|工作区|项目(?:中|内|里)|仓库|目录|磁盘)(?:中|内|里|上|的)?[^。！？!?\n]{0,20}(?:现有|已有)?(?:原)?文件|(?:现有|已有)(?:的)?(?:本地|工作区|项目)?(?:原)?文件|(?:local|workspace|project|repository|on[- ]disk)\s+(?:existing\s+)?files?|existing\s+(?:local\s+|workspace\s+|project\s+)?files?/i
const MANAGED_ARTIFACT_DENIAL = /(?:不要|别|禁止|不允许|无需|不用|不得)[^。！？!?\n]{0,48}(?:artifact|托管产物|可下载产物|产物卡片)|(?:without|do\s+not|don't|dont|never|must\s+not|no)\s+[^.!?\n]{0,48}(?:managed\s+)?artifact/i
const LOCAL_PATH_CONTEXT = /(?:本地|工作区|当前?(?:的)?项目|项目(?:根)?目录|仓库|目录|磁盘|原文件|现有文件|已有文件|原版文件|local|workspace|project|repository|on[- ]disk|existing\s+file)/i
const LOCAL_MUTATION_ACTION = /(?:继续\s*)?(?:修改|编辑|更新|覆盖|改写|调整|优化|完善|润色|修复|替换|edit|update|modify|overwrite|revise|adjust|refine)\s*(?:这个|该|现有的?|已有的?|原版的?|原)?\s*$/i
const LOCAL_MUTATION_AFTER = /^\s*(?:这个|该|现有的?|已有的?|原版的?|原)?\s*(?:文件)?\s*(?:修改|编辑|更新|覆盖|改写|调整|优化|完善|润色|修复|替换|edit|update|modify|overwrite|revise|adjust|refine)\b/i
const FILE_CREATION_ACTION = /(?:新建|创建|生成|制作|导出|另存为|create|generate|make|produce|export|save\s+as)\s*(?:一个|一份|新的?|the|a|an)?\s*$/i
const LOCAL_PATCH_INTENT = /(?:修复|修改|编辑|更新|覆盖|改写|调整|优化|完善|润色|替换|fix|edit|update|modify|overwrite|revise|adjust|refine)/i
const ARTIFACT_CREATION_BEFORE = /(?:另外|另行|另外再|并另外|随后|之后|后再|再|重新)?\s*(?:新建|创建|生成|制作|导出|另存为|create|generate|make|produce|export|save\s+as)(?:[^。！？!?\n]{0,24})$/i
const ARTIFACT_CREATION_AFTER = /^[^，,；;。！？!?\n]{0,12}(?:新建|创建|生成|制作|导出|create|generate|make|produce|export)/i

const SINGLE_FILE_HTML_TARGET = /(?<container>(?:在|放[在到])\s*(?:同一|一|1|单)\s*个\s*html\b\s*(?:(?:文件|页面)\s*)?(?:里(?:面)?|内|中)|\b(?:in|into|as)\s+(?:an?|one|(?:a\s+)?(?:single|standalone|self-contained))\s+html\s+file\b)|单(?:一)?文件(?:的)?\s*html\b|(?:一个|一份)\s*html\b\s*文件|\b(?:single[- ]file\s+html|(?:a\s+)?(?:one|single|standalone|self-contained)\s+html\s+file)\b/iu
const SINGLE_HTML_OUTPUT_PREFIX = /(?:做成|写成|交付为|保存为|导出为|创建|制作|生成|构建|设计|编写|做|写)\s*(?:一个|一份)?\s*$|\b(?:create|make|build|generate|design|write|deliver)\s+(?:an?\s+)?$/iu
const SINGLE_HTML_ORDER_PREFIX = /^(?:(?:请|帮我|给我|麻烦(?:你)?|直接)\s*|(?:please|help\s+me)\s+){0,4}/iu
const SINGLE_HTML_CREATION_LEAD = /^(?:(?:(?:用|使用)\s*svg\s*)?(?:画|绘制|制作|创建|生成|设计|构建|编写|做(?:成|一个)|写(?:成|一个))|(?:draw|illustrate|create|make|build|generate|design|write)\b)/iu
const SINGLE_HTML_DISCUSSION_LEAD = /^(?:我(?:只是)?想(?:知道|了解|问)|(?:只|仅)?(?:解释|说明|告诉我|教我|讲解|分析)|为什么|如何|怎么|怎样|能否|是否|(?:can\s+you\s+)?(?:explain|describe|teach|tell\s+me|show\s+me\s+how)\b|(?:how|why|what)\b)/iu
const SINGLE_HTML_REPLY_ONLY = /(?:^|[，,。.!！；;\r\n])\s*(?:(?:请|本轮|本次|please\b)\s*)*(?:只读|(?:只|仅)(?:查看|分析|(?:在聊天里)?(?:贴(?:出)?|给(?:出)?|回(?:答|复)|输出|提供)\s*(?:(?:完整|html)\s*)*(?:代码|源码))|(?:read[- ]only|no[- ]write)\b|(?:just|only)\s+(?:paste|show|provide|return|reply\s+with)\b[^.!?;\r\n]{0,24}\b(?:code|source)\b)/iu
const SINGLE_HTML_WRITE_DENIAL = /(?:不要|别|禁止|不用|无需|不得|不)\s*(?:落盘|(?:写(?:入)?|保存|修改|编辑|改动)\s*(?:(?:任何|本地|html)\s*)*(?:文件|产物|到(?:磁盘|硬盘)|(?=[，,。.!！；;\r\n]|$)))|\b(?:do\s+not|don['’]t|never|without)\s+(?:writ(?:e|ing)|sav(?:e|ing)|modify(?:ing)?|edit(?:ing)?)\s+(?:(?:any|a|the|html)\s+)*(?:files?\b|artifacts?\b|to\s+disk\b)/iu

// An anonymous single-file HTML container is an output only when it belongs
// to a direct creation order, not to an example or a question about HTML.
export function classifySingleFileHtmlIntent(prompt = '', { intentMode = 'auto', readOnly = false } = {}) {
  const text = stripRemoteUrlReferences(artifactInstructionText(prompt)).trim()
  if (!SINGLE_FILE_HTML_TARGET.test(text)) return null
  const order = text.replace(SINGLE_HTML_ORDER_PREFIX, '')
  if (readOnly || String(intentMode).trim().toLowerCase() === 'answer'
    || SINGLE_HTML_DISCUSSION_LEAD.test(order) || SINGLE_HTML_REPLY_ONLY.test(text)
    || SINGLE_HTML_WRITE_DENIAL.test(text) || ARTIFACT_FILE_OUTPUT_DENIAL.test(text)
    || isToolFreeResponseRequest(text)
    || isExplicitCodeSnippetRequest(text)) return 'response'

  const firstSentence = order.split(/[。！？!?；;\r\n]|\.(?=\s|$)/u, 1)[0]
  const target = SINGLE_FILE_HTML_TARGET.exec(firstSentence)
  if (!target) return null
  const before = firstSentence.slice(Math.max(0, target.index - 48), target.index)
  if (DIRECT_NEGATION.test(before)) return 'response'
  if (target.index === 0) {
    const after = firstSentence.slice(target[0].length).replace(/^[\s，,:：]+/u, '')
    return SINGLE_HTML_CREATION_LEAD.test(after) ? 'create' : null
  }
  return SINGLE_HTML_CREATION_LEAD.test(firstSentence)
    && (target.groups.container || SINGLE_HTML_OUTPUT_PREFIX.test(before)) ? 'create' : null
}

/**
 * Resolve local/workspace targets independently from managed artifact formats.
 * One local HTML edit therefore cannot disable an independently requested PDF,
 * PPTX, DOCX, XLSX, or image artifact in the same user turn.
 */
export function resolveArtifactDeliveryTargets(prompt = '', {
  priorArtifacts = [],
  priorArtifactTypes = [],
  hasExplicitManagedArtifactReference = false,
  skillId = undefined,
  intentMode = 'auto',
  readOnly = false,
} = {}) {
  if (isToolFreeResponseRequest(prompt)) {
    return {
      target: ARTIFACT_DELIVERY_TARGETS.STANDALONE,
      intent: 'none',
      localFileTargets: [],
      workspaceArtifactTypes: [],
      managedArtifactTypes: [],
    }
  }
  const source = artifactInstructionText(prompt).trim()
  const { text, references } = extractFileTargetReferences(source)
  const prior = Array.isArray(priorArtifacts) ? priorArtifacts : []
  const hasPriorArtifactContext = prior.length > 0
    || (Array.isArray(priorArtifactTypes) && priorArtifactTypes.length > 0)
  const localFileTargets = []
  const managedFileTargets = []
  let hasLocalPatchIntent = false
  // “保留原文件名” describes the replacement disposition; its “原文件”
  // substring is not evidence that the named file lives in the workspace.
  // Mask it at equal length so reference indices continue to line up.
  ARTIFACT_FILENAME_PRESERVATION.lastIndex = 0
  const localCueText = text.replace(
    ARTIFACT_FILENAME_PRESERVATION,
    (match) => ' '.repeat(match.length),
  )
  ARTIFACT_FILENAME_PRESERVATION.lastIndex = 0
  const globallyLocal = WORKSPACE_FILE_CUE.test(localCueText)
    || MANAGED_ARTIFACT_DENIAL.test(localCueText)
    || /(?:当前项目根目录|项目根目录|工作目录|authorized\s+(?:workspace|directory))/i.test(localCueText)

  for (const reference of references) {
    const before = text.slice(Math.max(0, reference.index - 64), reference.index)
    const after = text.slice(reference.index + reference.length, reference.index + reference.length + 40)
    const around = localCueText.slice(
      Math.max(0, reference.index - 48),
      reference.index + reference.length + 48,
    )
    const explicitPath = /^(?:[a-z]:[\\/]|\.{1,2}[\\/]|[\\/])/i.test(reference.path)
      || /[\\/]/.test(reference.path)
    const matchesPrior = prior.some((artifact) => filenameEquals(artifact?.filename, reference.filename))
    const explicitManaged = hasExplicitManagedArtifactReference && matchesPrior
    const localContext = globallyLocal || LOCAL_PATH_CONTEXT.test(around)
    const mutationContext = LOCAL_MUTATION_ACTION.test(before) || LOCAL_MUTATION_AFTER.test(after)
    const creationContext = FILE_CREATION_ACTION.test(before)
    // Rendered page-N files are image-side verification outputs. Treating the
    // same token inside an HTML filename (for example product-page-123.html)
    // as a local derived output breaks an explicitly referenced managed page.
    const derivedOutputContext = reference.type === 'image'
      && /(?:render|verify|preview|screenshot|page[-_ ]?\d+|渲染|验证|预览|截图|逐页)/i.test(around)
    const local = explicitPath
      || localContext
      || MANAGED_ARTIFACT_DENIAL.test(source)
      || derivedOutputContext
      || (!explicitManaged && (mutationContext || !creationContext))
    ;(local ? localFileTargets : managedFileTargets).push({
      path: reference.path,
      filename: reference.filename,
      type: reference.type,
    })
    if (local && (mutationContext || LOCAL_PATCH_INTENT.test(before) || LOCAL_PATCH_INTENT.test(after))) {
      hasLocalPatchIntent = true
    }
  }

  const workspaceArtifactTypes = [...new Set(localFileTargets.map(({ type }) => type))]
  // File extensions are authoritative format declarations. Mask every
  // filename before running the looser semantic detector so a basename such
  // as report.pdf cannot also trigger DOCX through the word “report”. The
  // managed target types are unioned back explicitly below.
  const fileReferenceRanges = references
  let residualText = text
  for (const reference of [...fileReferenceRanges].sort((a, b) => b.index - a.index)) {
    residualText = `${residualText.slice(0, reference.index)}${' '.repeat(reference.length)}${residualText.slice(reference.index + reference.length)}`
  }

  const resolvedSkill = skillId === undefined ? parseArtifactSkillId(source) : skillId
  const skillType = typeForArtifactTool(resolveArtifactToolForSkillId(resolvedSkill))
  const residualSkill = skillType && workspaceArtifactTypes.includes(skillType) ? null : resolvedSkill
  if (!residualSkill && skillType) {
    residualText = residualText.replace(SKILL_PREFIX, (match) => ' '.repeat(match.length))
  }
  const singleFileHtmlIntent = classifySingleFileHtmlIntent(residualText, { intentMode, readOnly })
  const residualIntent = detectArtifactIntentRaw(residualText, {
    skillId: residualSkill,
    singleFileHtmlIntent,
    priorArtifactTypes: localFileTargets.length > 0 ? [] : priorArtifactTypes,
    hasPriorArtifact: localFileTargets.length === 0 && hasPriorArtifactContext,
  })
  const residualIntentTypes = intentTypes(residualIntent)
  // A local patch often names content inside the file (for example “fix the
  // image rotation in gallery.html”). Those nouns are patch subjects, not a
  // request for a second managed artifact. Preserve only independently stated
  // creation clauses such as “then generate a marketing image”.
  const explicitCreationTypes = Object.keys(ARTIFACT_TERMS)
    .filter((type) => (type !== 'html' || singleFileHtmlIntent !== 'response')
      && hasExplicitArtifactCreationRequest(residualText, type))
  if (hasUnnegatedExplicitImageCreation(residualText) && !explicitCreationTypes.includes('image')) {
    explicitCreationTypes.push('image')
  }
  const managedResidualTypes = hasLocalPatchIntent ? explicitCreationTypes : residualIntentTypes
  const managedArtifactTypes = [...new Set([
    ...managedFileTargets.map(({ type }) => type),
    ...managedResidualTypes,
  ])]

  const hasLocal = localFileTargets.length > 0
  const hasManaged = managedArtifactTypes.length > 0
  const hasPriorArtifact = prior.length > 0
  const target = hasLocal && hasManaged
    ? ARTIFACT_DELIVERY_TARGETS.MIXED
    : hasLocal
      ? ARTIFACT_DELIVERY_TARGETS.WORKSPACE_FILE
      : hasPriorArtifact && isArtifactRevisionRequest(source, { hasPriorArtifact: true })
        ? ARTIFACT_DELIVERY_TARGETS.MANAGED_ARTIFACT
        : ARTIFACT_DELIVERY_TARGETS.STANDALONE

  return {
    target,
    intent: hasLocalPatchIntent
      ? hasManaged ? 'mixed_intent' : 'patch_intent'
      : hasManaged ? 'create_intent' : 'none',
    localFileTargets,
    workspaceArtifactTypes,
    managedArtifactTypes,
  }
}

export function resolveArtifactDeliveryTarget(prompt = '', options = {}) {
  return resolveArtifactDeliveryTargets(prompt, options).target
}


export function isArtifactRevisionRequest(prompt = '', { hasPriorArtifact = false } = {}) {
  if (isToolFreeResponseRequest(prompt)) return false
  const text = artifactInstructionText(prompt).trim()
  if (!text
    || GLOBAL_DENIAL.test(text)
    || ARTIFACT_FILE_OUTPUT_DENIAL.test(text)
    || ARTIFACT_REDO_DISCUSSION.test(text)
    || ARTIFACT_REVISION_DENIAL.test(text)
    || ARTIFACT_REVISION_DISCUSSION.test(text)
    || ARTIFACT_REVISION_EXPLANATION_QUESTION.test(text)) return false
  const existingAssetPlacement = isExistingAssetPlacement(text)
  const actionText = text.replace(ARTIFACT_REVISION_SHORT_DENIAL, ' ')
  ARTIFACT_REVISION_SHORT_DENIAL.lastIndex = 0
  // Route redo verbs through the command-boundary parser, including the older
  // redo/redesign aliases; their appearance in a question/denial is not consent.
  const nonRedoActionText = actionText.replace(new RegExp(ARTIFACT_REDO_VERB.source, 'gi'), ' ')
    // These compound words discuss tools/work, not the short visual-edit verb
    // “调”. Keep explicit edits elsewhere in the same instruction detectable.
    .replace(/调(?:用|试|查|研|度|取)/g, ' ')
  const explicitRevision = ARTIFACT_REVISION_ACTION.test(nonRedoActionText)
    || hasDirectArtifactRedo(actionText)
    || ARTIFACT_OBJECT_TRANSFORMATION.test(actionText)
    || existingAssetPlacement
    || resolveArtifactRevisionMode(text) !== 'unspecified'
  if (explicitRevision || !hasPriorArtifact) return explicitRevision
  if (ARTIFACT_REVISION_CONTEXTUAL_DENIAL.test(text)
    || ARTIFACT_REVISION_CONTEXTUAL_QUESTION.test(text)) return false
  return ARTIFACT_REVISION_CONTEXTUAL_CONTINUE.test(text)
    || ARTIFACT_REVISION_CONTEXTUAL_PLACEMENT.test(text)
    || ARTIFACT_REVISION_CONTEXTUAL_FEEDBACK.test(text)
}

function normalizePriorArtifactTypes(values) {
  return new Set((Array.isArray(values) ? values : [])
    .map((value) => String(value || '').trim().toLowerCase().replace(/^\./, ''))
    .map((value) => value === 'ppt' ? 'pptx' : value === 'doc' ? 'docx' : value === 'xls' ? 'xlsx' : value)
    .filter((value) => Object.hasOwn(ARTIFACT_TERMS, value)))
}

function clauseAroundOccurrence(text, match) {
  const start = Math.max(
    text.lastIndexOf('。', match.index - 1),
    text.lastIndexOf('！', match.index - 1),
    text.lastIndexOf('？', match.index - 1),
    text.lastIndexOf('!', match.index - 1),
    text.lastIndexOf('?', match.index - 1),
    text.lastIndexOf('\n', match.index - 1),
  ) + 1
  const tail = text.slice(match.index + match[0].length)
  const boundary = tail.search(/[。！？!?\n]/)
  const end = boundary < 0 ? text.length : match.index + match[0].length + boundary
  return text.slice(start, end)
}

function artifactMentionIsInputMaterial(text, match, type) {
  const before = text.slice(Math.max(0, match.index - 72), match.index)
  const after = text.slice(match.index + match[0].length, match.index + match[0].length + 96)
  const clause = clauseAroundOccurrence(text, match)
  const otherTypeMentioned = Object.entries(ARTIFACT_TERMS).some(([candidate, matcher]) => {
    if (candidate === type) return false
    const probe = new RegExp(matcher.source, matcher.flags.replace('g', ''))
    return probe.test(clause)
  })
  if (!otherTypeMentioned) return false

  const inputRelationship = ARTIFACT_INPUT_ACTION_BEFORE.test(before)
    || ARTIFACT_INPUT_AFTER.test(after)
    || ARTIFACT_COMPOUND_MODIFIER_AFTER.test(after)
  const conversionConnector = after.match(/^[^。！？!?；;\n]{0,48}?\b(?:to|into|as)\b/i)
  const conversionTarget = conversionConnector
    ? after.slice(conversionConnector[0].length)
    : ''
  const conversionSource = Boolean(conversionConnector && Object.entries(ARTIFACT_TERMS).some(([candidate, matcher]) => {
    if (candidate === type) return false
    const probe = new RegExp(matcher.source, matcher.flags.replace('g', ''))
    return probe.test(conversionTarget)
  }))
  if (!inputRelationship && !conversionSource) return false

  // English conversion clauses put the source format before to/into/as and
  // the requested output after it: "convert PDF to images" must expose only
  // generate_image, never create_pdf as a second deliverable.
  if (conversionSource) return true

  // A direct request such as "生成图片并做网站" is genuinely multi-output.
  // Existing/input material wording, or a compound noun such as "图片画廊网站",
  // makes the same mention an input/topic instead of a second deliverable.
  const directProduction = ARTIFACT_PRODUCTION_BEFORE.test(before)
    || ARTIFACT_OUTPUT_RELATION_BEFORE.test(before)
  const compoundModifier = ARTIFACT_COMPOUND_MODIFIER_AFTER.test(after)
  if (compoundModifier) return true
  return !directProduction
}

/**
 * Bind a generic correction such as “I never asked it to generate that” to
 * the closest artifact mention instead of denying every format in the turn.
 * An explicit object in the same comma-delimited clause wins; otherwise the
 * correction refers back to the nearest preceding artifact mention.
 */
function occurrenceIsDeniedByCorrection(text, match, type) {
  const sentenceStart = Math.max(
    text.lastIndexOf('。', match.index - 1),
    text.lastIndexOf('！', match.index - 1),
    text.lastIndexOf('？', match.index - 1),
    text.lastIndexOf('!', match.index - 1),
    text.lastIndexOf('?', match.index - 1),
    text.lastIndexOf('\n', match.index - 1),
  ) + 1
  const sentenceTail = text.slice(match.index + match[0].length)
  const sentenceBoundary = sentenceTail.search(/[。！？!?\n]/)
  const sentenceEnd = sentenceBoundary < 0
    ? text.length
    : match.index + match[0].length + sentenceBoundary
  const denialProbe = new RegExp(GLOBAL_DENIAL.source, GLOBAL_DENIAL.flags.includes('g')
    ? GLOBAL_DENIAL.flags
    : `${GLOBAL_DENIAL.flags}g`)

  for (const denial of text.slice(sentenceStart, sentenceEnd).matchAll(denialProbe)) {
    const denialStart = sentenceStart + denial.index
    const denialEnd = denialStart + denial[0].length
    const minorTail = text.slice(denialEnd, sentenceEnd)
    const minorBoundary = minorTail.search(/[，,；;]/)
    const minorEnd = minorBoundary < 0 ? sentenceEnd : denialEnd + minorBoundary
    const explicitObjects = artifactMentionsBetween(text, denialEnd, minorEnd)
    if (explicitObjects.length > 0) {
      if (explicitObjects.some((mention) => mention.type === type)) return true
      continue
    }

    const preceding = artifactMentionsBetween(text, sentenceStart, denialStart).at(-1)
    if (preceding?.type === type) return true
  }
  return false
}

function occurrenceIsExplicitRequest(text, match, type) {
  const before = text.slice(Math.max(0, match.index - 48), match.index)
  const after = text.slice(match.index + match[0].length, match.index + match[0].length + 32)
  const identifierPrefix = text.slice(Math.max(0, match.index - 16), match.index)

  if (ARTIFACT_CREATION_DENIAL_CLAUSE.test(clauseAroundOccurrence(text, match))) return false
  if (ARTIFACT_REDO_VERB.test(text) && ARTIFACT_SOFTWARE_SUBJECT_AFTER.test(after)) return false

  if (/(?:create|generate)[_-]$/i.test(identifierPrefix)) return false
  if (/^(?:报告|report)$/i.test(match[0])
    && RESULT_REPORT_OBJECT.test(after)
    && !ARTIFACT_PRODUCTION_BEFORE.test(before)) return false
  if (DIRECT_NEGATION.test(before) || NEGATION_AFTER.test(after)) return false
  if (AUTO_OR_ACCIDENTAL.test(before) || CAPABILITY_QUESTION.test(before)) return false
  if (occurrenceIsDeniedByCorrection(text, match, type)) return false
  if (artifactMentionIsInputMaterial(text, match, type)) return false
  if (type === 'image'
    && (IMAGE_MODE_STATE_BEFORE.test(before)
      || IMAGE_STATE_RESULT_AFTER.test(after)
      || IMAGE_REUSE_EXISTING_BEFORE.test(before))) return false

  const redoRequested = hasDirectArtifactRedo(text, match, type)
  const requested = BEFORE_ACTION.test(before)
    || ARTIFACT_OUTPUT_RELATION_BEFORE.test(before)
    || AFTER_ACTION.test(after)
    || redoRequested
  if (!requested) return false
  if (META_QUESTION.test(before) && !/(?:帮我|请|麻烦|给我|我要|我需要|我想要|make|create|generate|export|give\s+me|i\s+(?:want|need))[^。！？!?\n]{0,24}$/i.test(before)) {
    return false
  }
  if (META_AFTER.test(after) && !redoRequested
    && !/(?:修改|编辑|更新|优化|润色|重做|edit|update|revise|redesign)[^。！？!?\n]{0,20}$/i.test(before)) {
    return false
  }
  return true
}

function hasExplicitArtifactCreationRequest(prompt = '', type) {
  const text = artifactInstructionText(prompt).trim()
  const matcher = ARTIFACT_TERMS[type]
  if (!text || !matcher) return false
  matcher.lastIndex = 0
  for (const match of text.matchAll(matcher)) {
    if (!occurrenceIsExplicitRequest(text, match, type)) continue
    const before = text.slice(Math.max(0, match.index - 64), match.index)
    const after = text.slice(match.index + match[0].length, match.index + match[0].length + 32)
    if (ARTIFACT_CREATION_BEFORE.test(before) || ARTIFACT_CREATION_AFTER.test(after)) return true
  }
  return false
}

export function hasExplicitArtifactRequest(prompt = '', type) {
  if (isToolFreeResponseRequest(prompt)) return false
  const text = artifactInstructionText(prompt).trim()
  const matcher = ARTIFACT_TERMS[type]
  if (!text || !matcher || ARTIFACT_REVISION_EXPLANATION_QUESTION.test(text)
    || ARTIFACT_FILE_OUTPUT_DENIAL.test(text) || ARTIFACT_REDO_DISCUSSION.test(text)) return false
  // Denials are scoped to each concrete format occurrence below. Treating a
  // sentence-wide denial as universal would turn “continue the website, but
  // do not generate a new image” into no artifact intent at all. The image
  // occurrence is rejected by DIRECT_NEGATION while the positive website
  // request remains authorized.
  matcher.lastIndex = 0
  for (const match of text.matchAll(matcher)) {
    if (occurrenceIsExplicitRequest(text, match, type)) return true
  }
  return false
}

function detectArtifactIntentRaw(prompt = '', {
  skillId = undefined,
  singleFileHtmlIntent = null,
  priorArtifactTypes = [],
  hasPriorArtifact = false,
} = {}) {
  const text = artifactInstructionText(prompt)
  const revisionRequest = isArtifactRevisionRequest(text, {
    hasPriorArtifact: hasPriorArtifact || priorArtifactTypes.length > 0,
  })
  const resolvedSkill = skillId === undefined ? parseArtifactSkillId(text) : skillId
  const skillTool = resolvedSkill ? resolveArtifactToolForSkillId(resolvedSkill) : null
  const explicitPptx = hasExplicitArtifactRequest(text, 'pptx')
  const explicitDocx = hasExplicitArtifactRequest(text, 'docx')
  const explicitXlsx = hasExplicitArtifactRequest(text, 'xlsx')
  const explicitHtml = singleFileHtmlIntent === null
    ? hasExplicitArtifactRequest(text, 'html') : singleFileHtmlIntent === 'create'
  const explicitPdf = hasExplicitArtifactRequest(text, 'pdf')
  const explicitNonImageArtifact = explicitPptx || explicitDocx || explicitXlsx || explicitHtml || explicitPdf
  const existingAssetPlacement = isExistingAssetPlacement(text)
    && (revisionRequest || explicitNonImageArtifact)
  const existingImageCollectionInput = explicitNonImageArtifact
    && (EXISTING_IMAGE_COLLECTION_INPUT.test(text)
      || (EXISTING_IMAGE_SET_CONTEXT.test(text) && EXISTING_IMAGE_REUSE_CONTEXT.test(text)))
  const additionalImageProduction = ADDITIONAL_IMAGE_PRODUCTION.test(text)
  // In "use this image as the background", the image is an input asset, not
  // a request to generate a second image artifact. An independent clause such
  // as "also generate a new illustration" remains explicit production.
  const explicitImage = (hasExplicitArtifactRequest(text, 'image') || hasUnnegatedExplicitImageCreation(text))
    && (!(existingAssetPlacement || existingImageCollectionInput || singleFileHtmlIntent === 'create')
      || additionalImageProduction)
  const allowAdditionalFormat = (type) => Boolean(
    ADDITIONAL_ARTIFACT_CUE.test(text)
      && STRONG_ARTIFACT_FORMAT[type]?.test(text)
      && (type === 'html' ? explicitHtml : hasExplicitArtifactRequest(text, type)),
  )
  const pptx = skillTool === 'create_pptx' || (skillTool ? allowAdditionalFormat('pptx') : explicitPptx)
  const explicitAny = Boolean(skillTool || explicitPptx || explicitDocx || explicitXlsx || explicitHtml || explicitPdf || explicitImage)
  const inherited = (!explicitAny || existingAssetPlacement)
    && revisionRequest
    ? normalizePriorArtifactTypes(priorArtifactTypes)
    : new Set()
  // When an existing/uploaded image is being placed into another deliverable,
  // that image is input material. A previously delivered image artifact must
  // not turn the revision into a second generate_image requirement. Keep the
  // surrounding HTML/PPTX/DOCX/etc. contract and require image generation only
  // when the user independently asks for a new image.
  if (existingAssetPlacement && !additionalImageProduction) inherited.delete('image')
  return {
    pptx: pptx || inherited.has('pptx'),
    // "PPT report" / "PPT 汇报" describes the deck's purpose; it is not a
    // second Word deliverable. Once PPT intent is explicit, require both a
    // multi-deliverable cue and a strong Word/DOCX term before adding DOCX.
    docx: skillTool === 'create_docx'
      || (skillTool
        ? allowAdditionalFormat('docx')
        : explicitDocx && (!pptx || allowAdditionalFormat('docx'))) || inherited.has('docx'),
    xlsx: skillTool === 'create_xlsx' || (skillTool ? allowAdditionalFormat('xlsx') : explicitXlsx) || inherited.has('xlsx'),
    html: skillTool === 'create_html_app' || (skillTool ? allowAdditionalFormat('html') : explicitHtml) || inherited.has('html'),
    pdf: skillTool === 'create_pdf' || (skillTool ? allowAdditionalFormat('pdf') : explicitPdf) || inherited.has('pdf'),
    image: skillTool === 'generate_image' || (skillTool ? allowAdditionalFormat('image') : explicitImage) || inherited.has('image'),
  }
}

export function detectArtifactIntent(prompt = '', options = {}) {
  const delivery = resolveArtifactDeliveryTargets(prompt, options)
  const managed = new Set(delivery.managedArtifactTypes)
  return Object.fromEntries(Object.keys(ARTIFACT_TERMS).map((type) => [type, managed.has(type)]))
}
