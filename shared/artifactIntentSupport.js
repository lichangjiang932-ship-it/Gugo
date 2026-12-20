export const PPT_SKILL_ID_ALIASES = Object.freeze([
  'ppt',
  'ppt-master',
  'axippt',
  'htmlppt',
  'guizang-ppt',
])

const PPT_SKILL_ID_ALIAS_SET = new Set(PPT_SKILL_ID_ALIASES)

export function canonicalizeSkillId(skillId) {
  const value = String(skillId ?? '').trim()
  if (!value) return null
  return PPT_SKILL_ID_ALIAS_SET.has(value.toLowerCase()) ? 'ppt' : value
}

const SKILL_ARTIFACT_TOOL = Object.freeze({
  ppt: 'create_pptx',
  doc: 'create_docx',
  excel: 'create_xlsx',
  webpage: 'create_html_app',
  pdf: 'create_pdf',
  image: 'generate_image',
})

const SKILL_ID_ALIASES = Object.freeze({
  doc: ['doc', 'write-doc'],
  excel: ['excel', 'analyze-excel'],
  webpage: ['webpage', 'html', 'website'],
  pdf: ['pdf'],
  image: ['image', 'imagegen', 'image-gen'],
})

export function resolveArtifactToolForSkillId(skillId) {
  const id = String(canonicalizeSkillId(skillId) || '').toLowerCase()
  if (SKILL_ARTIFACT_TOOL[id]) return SKILL_ARTIFACT_TOOL[id]
  for (const [kind, aliases] of Object.entries(SKILL_ID_ALIASES)) {
    if (aliases.includes(id)) return SKILL_ARTIFACT_TOOL[kind]
  }
  return null
}

// Only mask compound words while testing negation. Keep reference positions,
// filenames and the original prompt intact for all other interpretation.
export function artifactDenialText(text) {
  return text.replace(/((?<!部)分|[识级类特区性差鉴辨甄])别/gu, '$1 ')
}

const CODE_SNIPPET_DENIAL = /(?:不要|别|无需|不用|禁止|避免)[^。！？!?\n]{0,24}(?:代码|源码|code|source)|(?:do\s+not|don't|dont|never|without)[^.!?\n]{0,24}(?:code|source)/i
const EXPLICIT_CODE_SNIPPET_REQUEST = /(?:代码片段|源码片段|示例代码|完整代码|完整源码|(?:html|css|javascript|typescript|python|java|c\+\+|sql)\s*(?:代码|源码)|\bcode\s+snippet\b|\bfull\s+source(?:\s+code)?\b)|(?:给我|输出|提供|展示|贴出|发我|返回|生成|写出)[^。！？!?\n]{0,20}(?:代码|源码)|(?:show|provide|print|paste|return|write|give\s+me)[^.!?\n]{0,20}(?:code|source)/i
const PDF_TO_IMAGE_CONVERSION = /(?:\b(?:convert|render|export)\b[^。！？!?;\n]{0,64}\bpdf\b[^。！？!?;\n]{0,32}\b(?:to|into|as)\b[^。！？!?;\n]{0,24}\b(?:images?|pictures?|png|jpe?g|webp)\b|(?:把|将)?[^。！？!?；;\n]{0,24}(?:pdf|\.pdf)[^。！？!?；;\n]{0,24}(?:转(?:换)?(?:成|为)|导出(?:成|为)|渲染(?:成|为)|生成)[^。！？!?；;\n]{0,16}(?:图片|图像|png|jpe?g|webp))/i

export const ARTIFACT_TERMS = Object.freeze({
  pptx: /\bpptx?\b|\.pptx?\b|power\s*point|幻灯片|演示文稿|演示稿|路演稿|课件|slide\s*deck|\bpresentation\b|\bdeck\b|\bslides?\b/gi,
  docx: /\bdocx?\b|\.docx?\b|\bword\b|word\s*文档|文档|报告|会议纪要|纪要|周报|合同|简历|\bdocuments?\b|\breports?\b|\bminutes\b/gi,
  xlsx: /\bxlsx?\b|\.xlsx?\b|\bexcel\b|工作簿|电子表格|表格|spread\s*sheet|\bworkbook\b/gi,
  html: /\bhtml?\b|\.html?\b|\bweb\s*page\b|\bwebsite\b|\blanding\s*page\b|网页|网站|落地页/gi,
  pdf: /\bpdf\b|\.pdf\b|便携式文档/gi,
  image: /\bimages?\b|\bpictures?\b|\bphotos?\b|\billustrations?\b|\bposters?\b|\blogos?\b|\bmarketing\s+(?:images?|graphics?|art)\b|\bcover\s+art\b|\bhero\s+art\b|\u56fe\u7247|\u56fe\u50cf|\u63d2\u56fe|\u63d2\u753b|\u914d\u56fe|\u6d77\u62a5|\u8425\u9500\u56fe|\u5ba3\u4f20\u56fe|\u5e7f\u544a\u56fe|\u5c01\u9762\u56fe|\u5fbd\u6807|(?:\u54c1\u724c)?\u6807\u5fd7/gi,
})

const ARTIFACT_TYPE_BY_EXTENSION = Object.freeze({
  ppt: 'pptx',
  pptx: 'pptx',
  doc: 'docx',
  docx: 'docx',
  xls: 'xlsx',
  xlsx: 'xlsx',
  htm: 'html',
  html: 'html',
  pdf: 'pdf',
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  webp: 'image',
  gif: 'image',
  svg: 'image',
})
const ARTIFACT_TYPE_ORDER = Object.freeze(Object.keys(ARTIFACT_TERMS))
const FILE_TARGET_REFERENCE = /(?:[a-z]:[\\/]|\.{1,2}[\\/]|[\\/])?(?:[^\s"'`“”‘’<>|?*，。；：！？（）()\u005b\u005d【】{}\\/]+[\\/])*[^\s"'`“”‘’<>|?*，。；：！？（）()\u005b\u005d【】{}\\/]+\.(?:pptx?|docx?|xlsx?|html?|pdf|png|jpe?g|webp|gif|svg)(?=$|[\s"'`“”‘’<>（）()\u005b\u005d【】{},;:，。；：！？])/giu
const REMOTE_URL_REFERENCE = /\b(?:https?|ftp):\/\/[a-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/giu
const LEADING_FILE_ACTION = /^(?:(?:请|帮我|麻烦|给我|直接|继续|把|将|再|重新)\s*)*(?:新建|创建|生成|制作|导出|修改|编辑|更新|覆盖|打开|读取|检查)\s*/iu
export const SKILL_PREFIX = /^\/([a-z0-9_-]+)(?:\s|$)/i

export const ARTIFACT_DELIVERY_TARGETS = Object.freeze({
  WORKSPACE_FILE: 'workspace_file',
  MANAGED_ARTIFACT: 'managed_artifact',
  MIXED: 'mixed',
  STANDALONE: 'standalone',
})

function maskRemoteUrlReferences(prompt = '') {
  REMOTE_URL_REFERENCE.lastIndex = 0
  const masked = String(prompt || '').replace(REMOTE_URL_REFERENCE, (url) => ' '.repeat(url.length))
  REMOTE_URL_REFERENCE.lastIndex = 0
  return masked
}

export function stripRemoteUrlReferences(prompt = '') {
  REMOTE_URL_REFERENCE.lastIndex = 0
  const stripped = String(prompt || '').replace(REMOTE_URL_REFERENCE, ' ')
  REMOTE_URL_REFERENCE.lastIndex = 0
  return stripped
}

const ARTIFACT_INSTRUCTION_REFERENCE = /```[\s\S]*?(?:```|(?![\s\S]))|~~~[\s\S]*?(?:~~~|(?![\s\S]))|^\s*>[^\n]*|`[^`\n]*`|“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"|(?<![\p{L}\p{N}])'[^'\n]*'/gmu
const QUOTED_ARTIFACT_ACTION = /(?:重做|重制|重新|再做|修改|编辑|生成|创建|制作|导出|\b(?:redo|remake|rebuild|recreate|regenerate|redesign|revise|edit|make|create|generate|export)\b)/i

// Quoted instructions and code are input, not a new authorization. Keep
// quoted format names and exact filenames intact ("PPT", `slides.pptx`),
// and mask references at equal length so file/format offsets stay valid.
export function artifactInstructionText(prompt = '') {
  return String(prompt || '').replace(ARTIFACT_INSTRUCTION_REFERENCE, (reference) => {
    if (/^(?:```|~~~|\s*>)/.test(reference)) return reference.replace(/[^\r\n]/g, ' ')
    const content = reference.slice(1, -1)
    const { references } = extractFileTargetReferences(content)
    if (references.length === 1 && references[0].raw === content) return reference
    return reference.startsWith('`') || QUOTED_ARTIFACT_ACTION.test(content)
      ? reference.replace(/[^\r\n]/g, ' ')
      : reference
  })
}

function normalizeFileTargetPath(value = '') {
  const raw = String(value || '').trim()
  if (!raw) return ''
  const withoutAction = /[\\/]/.test(raw) || /^[a-z]:/i.test(raw)
    ? raw
    : raw.replace(LEADING_FILE_ACTION, '')
  return withoutAction.trim()
}

function fileTargetType(path = '') {
  const match = String(path || '').match(/\.([a-z0-9]+)$/i)
  return match ? ARTIFACT_TYPE_BY_EXTENSION[match[1].toLowerCase()] || null : null
}

export function extractFileTargetReferences(prompt = '') {
  const text = maskRemoteUrlReferences(prompt)
  FILE_TARGET_REFERENCE.lastIndex = 0
  const references = []
  const seen = new Set()
  let previousEnd = 0
  for (const match of text.matchAll(FILE_TARGET_REFERENCE)) {
    // The token matcher stops at whitespace. Recover a drive-qualified
    // directory prefix without crossing a previous file or clause boundary.
    const prefix = /[\\/]/u.test(match[0]) && !/^[a-z]:/iu.test(match[0])
      ? text.slice(previousEnd, match.index).match(/[a-z]:[\\/][^\r\n"'`“”‘’<>|?*,;:，。；：！？]* $/iu)?.[0]
      : ''
    const raw = (prefix || '') + match[0]
    previousEnd = match.index + match[0].length
    const path = normalizeFileTargetPath(raw)
    const type = fileTargetType(path)
    if (!path || !type) continue
    const normalized = path.replace(/\\/g, '/').toLowerCase()
    if (seen.has(normalized)) continue
    seen.add(normalized)
    references.push({
      path,
      filename: path.split(/[\\/]/).pop() || path,
      type,
      index: previousEnd - raw.length,
      length: raw.length,
      raw,
    })
  }
  FILE_TARGET_REFERENCE.lastIndex = 0
  return { text, references }
}

export function typeForArtifactTool(toolName = '') {
  return Object.entries({
    pptx: 'create_pptx',
    docx: 'create_docx',
    xlsx: 'create_xlsx',
    html: 'create_html_app',
    pdf: 'create_pdf',
    image: 'generate_image',
  }).find(([, tool]) => tool === toolName)?.[0] || null
}

export function filenameEquals(left = '', right = '') {
  return String(left || '').trim().toLowerCase() === String(right || '').trim().toLowerCase()
}

export function intentTypes(intent = {}) {
  return ARTIFACT_TYPE_ORDER.filter((type) => intent?.[type] === true)
}

export function isExplicitCodeSnippetRequest(prompt = '') {
  const text = String(prompt || '').trim()
  return Boolean(
    text
      && !CODE_SNIPPET_DENIAL.test(artifactDenialText(text))
      && EXPLICIT_CODE_SNIPPET_REQUEST.test(text),
  )
}

export function isPdfToImageConversionRequest(prompt = '') {
  return PDF_TO_IMAGE_CONVERSION.test(String(prompt || ''))
}

export function parseArtifactSkillId(prompt = '') {
  const match = String(prompt || '').trim().match(SKILL_PREFIX)
  return match ? canonicalizeSkillId(match[1]) : null
}

// A command to place an existing image modifies the intended artifact, not
// the image itself. Require a command boundary rather than a substring match.
const ARTIFACT_REVISION_PLACEMENT = /(?:^|[\n。！？!?；;，,])\s*(?:(?:(?:请|帮我|麻烦(?:你)?|直接|继续|再|只)\s*)*(?:(?:把|将)\s*[^。！？!?；;\n]{1,40}?(?:作为|设为|设置为|设成|用作|当作|当)\s*(?:网页|网站|页面|首页|文档|幻灯片|演示)?\s*(?:的)?\s*(?:背景(?:图|图片)?|封面(?:图|图片)?|主视觉)(?:使用)?|(?:用|使用|以)\s*[^。！？!?；;\n]{1,40}?(?:作为|用作|当作|来做|做(?:成)?)\s*(?:网页|网站|页面|首页|文档|幻灯片|演示)?\s*(?:的)?\s*(?:背景(?:图|图片)?|封面(?:图|图片)?|主视觉))|(?:(?:please\s+|(?:can|could|would)\s+you\s+)?(?:use|set|make)\s+(?:(?:this|that|these|those|the|my|your|uploaded|attached|provided|existing|current)\s+){0,4}(?:image|photo|picture|portrait|attachment)\s+(?:(?:as|for)\s+)?(?:(?:the|an?)\s+)?(?:(?:website|webpage|page|document|slide|deck)\s+)?(?:background(?!\s+(?:information|context|material|reference)\b)|cover|hero(?:\s+(?:image|art))?)))/i
const EXISTING_ASSET_PLACEMENT = /(?:(?:这|那|该|此)(?:一)?(?:张|幅|个)?(?:人物)?(?:图|图片|图像|照片)|(?:上传(?:的)?|附件(?:中|里|的)?|我(?:上传|提供|发)(?:的)?)[^。！？!?；;\n]{0,12}(?:(?:人物)?(?:图|图片|图像|照片|附件)|[^\s。！？!?；;]+\.(?:avif|gif|jpe?g|png|webp))|attachment:\/\/[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}|[^\s。！？!?；;]+\.(?:avif|gif|jpe?g|png|webp)|(?:(?:this|that|these|those|my|your)\s+)(?:(?:attached|uploaded|provided|existing|current)\s+)?(?:image|photo|picture|portrait|attachment)|(?:the\s+)?(?:attached|uploaded|provided|existing|current)\s+(?:image|photo|picture|portrait|attachment))/i
const EXISTING_ASSET_MUTATION_COMMAND_PREFIX = /^(?:(?:请|帮我|麻烦(?:你)?|直接|继续|再|只)\s*)*(?:(?:把|将|在|向|给|用|使用)\s*|(?:please\s+)?(?:add|insert|put|place|embed|use|set|replace)\b)/i
const EXISTING_ASSET_MUTATION_ACTION_BEFORE = /(?:加入|添加|插入|放入|放进|放到|置入|嵌入|作为|用作|设为|设置为|设成|替换为|(?:add|insert|put|place|embed|use|set|replace))\s*$/i
const EXISTING_ASSET_MUTATION_ACTION_AFTER = /^\s*(?:加入|添加|插入|放入|放进|放到|置入|嵌入|作为|用作|设为|设置为|设成|替换为)/i

export function isExistingAssetPlacement(text = '') {
  const value = String(text || '').trim()
  const placement = value.match(ARTIFACT_REVISION_PLACEMENT)?.[0] || ''
  if (placement && EXISTING_ASSET_PLACEMENT.test(placement)) return true
  const assetPattern = new RegExp(
    EXISTING_ASSET_PLACEMENT.source,
    EXISTING_ASSET_PLACEMENT.flags.includes('g')
      ? EXISTING_ASSET_PLACEMENT.flags
      : `${EXISTING_ASSET_PLACEMENT.flags}g`,
  )
  for (const asset of value.matchAll(assetPattern)) {
    const before = value.slice(Math.max(0, asset.index - 48), asset.index)
    const after = value.slice(asset.index + asset[0].length, asset.index + asset[0].length + 48)
    const clauseStart = Math.max(
      value.lastIndexOf('\n', asset.index - 1),
      value.lastIndexOf('。', asset.index - 1),
      value.lastIndexOf('！', asset.index - 1),
      value.lastIndexOf('？', asset.index - 1),
      value.lastIndexOf('；', asset.index - 1),
      value.lastIndexOf(';', asset.index - 1),
      value.lastIndexOf('，', asset.index - 1),
      value.lastIndexOf(',', asset.index - 1),
    )
    const commandClause = value.slice(clauseStart + 1).trimStart()
    if (EXISTING_ASSET_MUTATION_COMMAND_PREFIX.test(commandClause)
      && (EXISTING_ASSET_MUTATION_ACTION_BEFORE.test(before)
        || EXISTING_ASSET_MUTATION_ACTION_AFTER.test(after))) return true
  }
  return false
}

// Shared format/negation cues used by the artifact intent and single-file HTML classifiers.
const DIRECT_NEGATION = /(?:不要|不再|别再?|禁止|避免|无需|不用|不需要|不可|不能|不应|不想要|勿|拒绝|防止|阻止|确保不会|没有要求|没要求|没有让|没让|没有叫你|没叫你|未要求|不是(?:让|要|要求|叫|需要|用来|来|想|打算|为了|指)|并非(?:让|要|要求|叫|需要)?|(?:没有|没|未)(?:有)?说(?:过)?(?:要)?|without|do\s+not|don't|dont|never|avoid|prevent|stop|must\s+not|should\s+not|no\s+need\s+to)[^，,；;。！？!?\n]{0,28}$/i

const STRONG_ARTIFACT_FORMAT = Object.freeze({
  pptx: /\bpptx?\b|\.pptx?\b|power\s*point|slide\s*deck|\bpresentation\b|\bdeck\b|\u5e7b\u706f\u7247|\u6f14\u793a\u6587\u7a3f|\u8bfe\u4ef6/i,
  docx: /\bdocx?\b|\.docx?\b|\bword\b|word\s*document|\u0057\u006f\u0072\u0064\s*\u6587\u6863|\u6587\u6863/i,
  xlsx: /\bxlsx?\b|\.xlsx?\b|\bexcel\b|spread\s*sheet|\bworkbook\b|\u5de5\u4f5c\u7c3f|\u7535\u5b50\u8868\u683c/i,
  html: /\bhtml?\b|\.html?\b|\bweb\s*page\b|\bwebsite\b|\blanding\s*page\b|\u7f51\u9875|\u7f51\u7ad9|\u843d\u5730\u9875/i,
  pdf: /\bpdf\b|\.pdf\b|\u4fbf\u643a\u5f0f\u6587\u6863/i,
  image: /\bimages?\b|\bpictures?\b|\bphotos?\b|\billustrations?\b|\bposters?\b|\u56fe\u7247|\u56fe\u50cf|\u63d2\u56fe|\u914d\u56fe|\u6d77\u62a5|\u5c01\u9762\u56fe/i,
})

export { DIRECT_NEGATION, STRONG_ARTIFACT_FORMAT }
