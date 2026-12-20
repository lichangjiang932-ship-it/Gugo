import assert from 'node:assert/strict'
import test from 'node:test'
import { artifactIntentRules } from '../shared/artifactIntentRules.js'
import {
  allowedArtifactTools,
  detectArtifactIntent,
  isArtifactRevisionRequest,
  resolveArtifactDeliveryTargets,
} from '../server/services/artifactIntent.js'

const priorPage = {
  priorArtifactTypes: ['html'],
  priorArtifacts: [{ type: 'html', filename: 'index.html' }],
}
const priorWithImage = { ...priorPage, priorArtifactTypes: ['html', 'image'] }

// Each row specifies the entire output set. A missing or extra generator is a failure.
const goldenCases = {
  G001: { prompt: '这个别做 PPT', tools: [] },
  G002: { prompt: '这一部分别生成 Word', tools: [] },
  G003: { prompt: '请分别制作 PPT 和 Word 报告，这个别做 PDF', tools: ['create_pptx', 'create_docx'] },
  G004: { prompt: '请分别生成 HTML、PDF 和 Excel 文件', tools: ['create_xlsx', 'create_html_app', 'create_pdf'] },
  G005: { prompt: '请生成一份 PDF 格式的报告', tools: ['create_pdf'] },
  G006: { prompt: '/webpage 生成季度报告', tools: ['create_html_app'] },
  G007: { prompt: '/ppt 请分别制作 PPT 和 Word 文档', tools: ['create_pptx', 'create_docx'] },
  G008: { prompt: '请生成 PPT，不要生成图片', tools: ['create_pptx'] },
  G009: { prompt: '请生成 PDF，图片不要生成', tools: ['create_pdf'] },
  G010: { prompt: '请生成 PDF，不是让你生成图片', tools: ['create_pdf'] },
  G011: { prompt: '不是让你，生成图片', tools: [] },
  G012: { prompt: '请生成图片，我没有让你生成', tools: [] },
  G013: { prompt: '不是让你制作 PPT，而是生成 Word 文档', tools: ['create_docx'] },
  G014: { prompt: '没有要求生成 PPT，请生成 PDF', tools: ['create_pdf'] },
  G015: { prompt: '生成 PPT，另外生成一张插图', tools: ['create_pptx', 'generate_image'] },
  G016: { prompt: '请生成一张图片，但不要生成任何文件', tools: [] },
  G017: { prompt: '请读取已有 Word 文档', tools: [] },
  G018: { prompt: '请把已有 PPT 修改一下', tools: ['create_pptx'] },
  G019: { prompt: '请生成 PPT，参考已有 PDF', tools: ['create_pptx'] },
  G020: { prompt: '请生成 PDF，参考已有 Word 文档', tools: ['create_pdf'] },
  G021: { prompt: '读取已有 report.pdf，生成 Word 文档', tools: ['create_docx'], workspace: ['pdf'] },
  G022: { prompt: 'convert PDF to images', tools: ['render_pdf_pages'] },
  G023: { prompt: '读取目录中的所有图片，制作一个网站', tools: ['create_html_app'] },
  G024: { prompt: '读取目录中的所有图片，制作一个网站，另外生成一张插图', tools: ['create_html_app', 'generate_image'] },
  G025: { prompt: '生成 report.pdf', tools: ['create_pdf'] },
  G026: { prompt: '不要生成 report.pdf', tools: [] },
  G027: { prompt: '生成 report.pdf，但不要生成任何文件', tools: [] },
  G028: { prompt: 'Do not create slides.pptx', tools: [] },
  G029: { prompt: '修改 index.html，不要生成 report.pdf', tools: [], workspace: ['html'], intent: 'patch_intent' },
  G030: { prompt: '修改 index.html，另外生成 report.pdf', tools: ['create_pdf'], workspace: ['html'], intent: 'mixed_intent' },
  G031: { prompt: '请评估参加活动的收益', options: priorPage, tools: [] },
  G032: { prompt: '请核对一下补贴金额', options: priorPage, tools: [] },
  G033: { prompt: '请帮我看一下附加费用', options: priorPage, tools: [] },
  G034: { prompt: '这个怎么修改的？', options: priorPage, tools: [] },
  G035: { prompt: '这份 PPT 是怎么修改的？', options: priorPage, tools: [] },
  G036: { prompt: '这个标题如何调整的', options: priorPage, tools: [] },
  G037: { prompt: '请核对一下补贴金额，再修改标题', options: priorPage, tools: ['create_html_app'], target: 'managed_artifact' },
  G038: { prompt: '把附加费用加到页尾', options: priorPage, tools: ['create_html_app'], target: 'managed_artifact' },
  G039: { prompt: '把它改得好看一点', options: priorPage, tools: ['create_html_app'], target: 'managed_artifact' },
  G040: { prompt: '中间空一行再补点内容', options: priorPage, tools: ['create_html_app'], target: 'managed_artifact' },
  G041: { prompt: '不要把标题调大', options: priorPage, tools: [] },
  G042: { prompt: '补一段说明', options: priorPage, tools: ['create_html_app'], target: 'managed_artifact' },
  G043: { prompt: '把标题调大一点', options: priorPage, tools: ['create_html_app'], target: 'managed_artifact' },
  G044: { prompt: '页面加个按钮', options: priorPage, tools: ['create_html_app'], target: 'managed_artifact' },
  G045: { prompt: '换个配色', options: priorPage, tools: ['create_html_app'], target: 'managed_artifact' },
  G046: { prompt: 'check your credit', options: priorPage, tools: [] },
  G047: { prompt: '查看工具调用记录', options: priorPage, tools: [] },
  G048: { prompt: '这个 PPT 解析器有问题，重新做一个。', options: priorPage, tools: [] },
  G049: { prompt: '请帮我修改这个 PPT 解析器', options: priorPage, tools: [] },
  G050: { prompt: '请帮我修改这个 PPT 解析器', tools: [] },
  G051: { prompt: '帮我修一下 PDF 导出器', options: priorPage, tools: [] },
  G052: { prompt: 'Build a PDF exporter', tools: [] },
  G053: { prompt: '请做一个 PDF 阅读器', tools: [] },
  G054: { prompt: '请制作一个 PPT 和一个 PDF 导出器', tools: ['create_pptx'] },
  G055: { prompt: '做一个 PDF 导出网页', tools: ['create_html_app'] },
  G056: { prompt: '请导出一个 PDF', tools: ['create_pdf'] },
  G057: { prompt: '请帮我修改这个 PPT', tools: ['create_pptx'] },
  G058: { prompt: '查看工具调用记录，然后调大字号', options: priorPage, tools: ['create_html_app'], target: 'managed_artifact' },
  G059: { prompt: '这里不足，请修改一下', options: priorPage, tools: ['create_html_app'], target: 'managed_artifact' },
  G060: { prompt: '这里不足，请修改一下', tools: [] },
  G061: { prompt: '请检查 create-pptx', tools: [] },
  G062: { prompt: '请报告真实测试结果', tools: [] },
  G063: { prompt: '修复自动生成 PPT 的问题', tools: [] },
  G064: { prompt: '能否生成 PPT？', tools: [] },
  G065: { prompt: '为什么生成 PPT？', tools: [] },
  G066: { prompt: '生成 PPT 有问题', tools: [] },
  G067: { prompt: '帮我做一个关于新能源的 PPT', tools: ['create_pptx'] },
  G068: { prompt: '这个 PPT 有问题，重新做一个。', tools: ['create_pptx'] },
  G069: { prompt: 'Create a logo for my website', tools: ['generate_image'] },
  G070: { prompt: '布局改为摩天轮，图片就全部竖起来', tools: [] },
  G071: { prompt: '请让图片全部竖起来', tools: [] },
  G072: { prompt: '请调用这些图片', tools: [] },
  G073: { prompt: '请生成截图', tools: [] },
  G074: { prompt: '请创建一个数据库视图', tools: [] },
  G075: { prompt: '请生成一张俯视图', tools: ['generate_image'] },
  G076: { prompt: '请画一张图', tools: ['generate_image'] },
  G077: { prompt: '把图片作为 PPT 背景', tools: ['create_pptx'] },
  G078: { prompt: '生成一个图片展示网站', tools: ['create_html_app'] },
  G079: { prompt: '/webpage 另外生成一份报告', tools: ['create_html_app'] },
  G080: { prompt: '做一个 PPT 和 Word 文档', tools: ['create_pptx'] },
  G081: { prompt: '请分别制作 PPT 和一份报告', tools: ['create_pptx'] },
  G082: { prompt: '请生成 PPT，另外生成 Word 文档', tools: ['create_pptx', 'create_docx'] },
  G083: { prompt: '生成一个网页', tools: ['create_html_app'] },
  G084: { prompt: '如何制作一个网页？', tools: [] },
  G085: { prompt: '修改 index.html，调整 PPT', tools: [], workspace: ['html'], intent: 'patch_intent' },
  G086: { prompt: '修改 index.html，另外生成 PDF', tools: ['create_pdf'], workspace: ['html'], intent: 'mixed_intent' },
  G087: { prompt: '/webpage 修改 index.html', tools: [], workspace: ['html'], intent: 'patch_intent' },
  G088: { prompt: '请生成 ./report.pdf', tools: [], workspace: ['pdf'] },
  G089: { prompt: '请生成 page-1.png', tools: [], workspace: ['image'] },
  G090: { prompt: '请修改 index.html', tools: ['create_html_app'], options: { ...priorPage, hasExplicitManagedArtifactReference: true }, target: 'managed_artifact' },
  G091: { prompt: '继续', tools: ['create_html_app'], options: priorPage, target: 'managed_artifact' },
  G092: { prompt: '标题太小了', tools: ['create_html_app'], options: priorPage, target: 'managed_artifact' },
  G093: { prompt: '是否继续？', tools: [], options: priorPage },
  G094: { prompt: '请把标题移到右边', tools: ['create_html_app'], options: priorPage, target: 'managed_artifact' },
  G095: { prompt: '请把这张图片作为背景', tools: ['create_html_app'], options: priorWithImage, target: 'managed_artifact' },
  G096: { prompt: '把它做成海报', tools: ['generate_image'], options: priorPage, target: 'managed_artifact' },
  G097: { prompt: '另存为新版本', tools: ['create_html_app'], options: priorPage, target: 'managed_artifact' },
  G098: { prompt: '不要重做', tools: [], options: priorPage },
  G099: { prompt: '解释如何重做 PPT', tools: [], options: priorPage },
  G100: { prompt: '我没有让你生成 PPT', tools: [], options: priorPage },
  G101: { prompt: '请解释怎么修改标题', tools: [], options: priorPage },
  G102: { prompt: '重新做一个', tools: ['create_html_app'], options: priorPage, target: 'managed_artifact' },
  G103: { prompt: '请修改这个 PPT', tools: ['create_pptx'], options: priorPage, target: 'managed_artifact' },
  G104: { prompt: '不要生成任何文件，修改标题', tools: [], options: priorPage },
  G105: { prompt: '标题太小了？', tools: [], options: priorPage },
  G106: { prompt: '文档请导出', tools: ['create_docx'] },
  G107: { prompt: '请生成 PPT，参考已有 PDF，另外生成一份 PDF', tools: ['create_pptx', 'create_pdf'] },
  G108: { prompt: '生成一个图片展示网站，读取目录中的所有图片', tools: ['create_html_app'] },
  G109: { prompt: '生成一个图片展示网站，使用已有图片', tools: ['create_html_app'] },
  G110: { prompt: '请讨论“生成 PPT”', tools: [] },
  G111: { prompt: '/ppt 请生成 Word 文档', tools: ['create_pptx'] },
  G112: { prompt: '/ppt 请生成 PPT，另外生成一张图片', tools: ['create_pptx', 'generate_image'] },
  G113: { prompt: '不要生成一张图', tools: [] },
  G114: { prompt: '请生成 PPT 和图片，使用已有图片，另外生成一张插图', tools: ['create_pptx', 'generate_image'] },
  G115: { prompt: '请生成一份 PPT 报告', tools: ['create_pptx'] },
  G116: { prompt: 'PPT', tools: [] },
  // An explicit format must not require coercing unrelated historical type data.
  G117: {
    prompt: '请修改这个 PPT', tools: ['create_pptx'], target: 'managed_artifact',
    options: { ...priorPage, priorArtifactTypes: [{ toString: null }] },
  },
  G118: { prompt: '不是让你，生成一张图', tools: [] },
  G119: { prompt: '请生成一张图，我没让你生成', tools: [] },
  G120: { prompt: '请生成 PPT，不是让你，生成一张图', tools: ['create_pptx'] },
  G121: { prompt: '请生成 PPT，另外生成一张图，我没让你生成', tools: ['create_pptx'] },
  G122: { prompt: '不是让你做 PPT，而是生成一张图', tools: ['generate_image'] },
  G123: { prompt: '不是让你做 PPT，而是生成 Word', tools: ['create_docx'] },
  G124: { prompt: '不是让你做 PPT，而是生成图片', tools: ['generate_image'] },
  G125: { prompt: '请生成一张图，不是让你生成 PDF', tools: ['generate_image'] },
  G126: { prompt: '我没有让你，生成一张图', tools: [] },
}

const formatByTool = {
  create_pptx: 'pptx', create_docx: 'docx', create_xlsx: 'xlsx',
  create_html_app: 'html', create_pdf: 'pdf', generate_image: 'image', render_pdf_pages: 'image',
}

for (const [id, example] of Object.entries(goldenCases)) {
  const { prompt, options, tools, workspace = [], intent, target } = example
  test(`artifact intent ${id}: ${prompt}`, () => {
    if (options) {
      assert.equal(isArtifactRevisionRequest(prompt, { hasPriorArtifact: true }), target === 'managed_artifact')
    }
    const delivery = resolveArtifactDeliveryTargets(prompt, options)
    const formats = tools.map(tool => formatByTool[tool])
    assert.deepEqual(delivery.managedArtifactTypes, formats)
    assert.deepEqual(delivery.workspaceArtifactTypes, workspace)
    assert.equal(delivery.intent, intent ?? (tools.length ? 'create_intent' : 'none'))
    assert.equal(delivery.target, target ?? (workspace.length ? (tools.length ? 'mixed' : 'workspace_file') : 'standalone'))
    const flags = detectArtifactIntent(prompt, options)
    assert.deepEqual(Object.keys(flags).filter(type => flags[type]), formats)
    assert.deepEqual([...allowedArtifactTools(prompt, options)], tools)
  })
}

test('Windows directories with spaces retain their full target without absorbing adjacent files', () => {
  const file = 'C:/Users/Test Account/Client Work/output/index.html'
  for (const prompt of ['请新建 ' + file, '请新建 "' + file + '"', '请新建 ' + file.replaceAll('/', '\\')]) {
    const { localFileTargets } = resolveArtifactDeliveryTargets(prompt)
    assert.deepEqual(localFileTargets.map(item => item.path.replaceAll('\\', '/')), [file])
  }
  const pair = resolveArtifactDeliveryTargets('修改 C:/a/page.html 和 ' + file)
  assert.deepEqual(pair.localFileTargets.map(item => item.path), ['C:/a/page.html', file])
})

// Keep priority independent of the examples attached to each rule.
const ruleOrder = {
  file: ['deniedFilename', 'localPath', 'renderedImage', 'referencedArtifact', 'newFilename'],
  namedOutput: ['editExplanation', 'fileDenial', 'redoDiscussion'],
  revision: [
    'correction', 'fileDenial', 'redoDiscussion', 'editDenial', 'editDiscussion',
    'editExplanation', 'edit', 'redo', 'transform', 'placeAsset', 'disposition', 'missingPrior',
    'contextualDenial', 'question', 'continuation', 'placement', 'feedback',
  ],
  material: ['existingSource', 'singleFormat', 'conversionSource', 'compoundModifier', 'sourceForOutput'],
  mention: [
    'qualifiedDocument', 'softwareSubject', 'toolIdentifier', 'reportResult', 'negated',
    'corrected', 'accidental', 'capability', 'inputMaterial', 'logoDestination', 'imageMode',
    'imageState', 'imageReuse', 'diagnostic', 'patchOnly', 'namedRedo', 'issueDescription',
    'actionBefore', 'outputRelation', 'actionAfter',
  ],
  imageOrder: ['screenshot', 'nonVisualView', 'negated', 'corrected'],
  format: ['primarySkill', 'responseOnly', 'pageOrder', 'explicitFormat', 'shortImage'],
  companion: ['additionalFormat', 'skillContent', 'deckContent'],
  image: ['independentImage', 'placedImage', 'collection', 'existingImages', 'pageIllustration'],
  inherit: ['sourceImage', 'existingContainer', 'implicitRevision'],
}

test('artifact intent rules retain their scope and priority', () => {
  assert.deepEqual(Object.keys(artifactIntentRules).sort(), Object.keys(ruleOrder).sort())
  for (const [scope, rules] of Object.entries(artifactIntentRules)) {
    assert.deepEqual(rules.map(rule => rule.name), ruleOrder[scope], scope)
  }
})

// These inputs deliberately exhaust a table without matching any predicate.
const fallbackCases = {
  file: ['G021', 'G087'],
  revision: ['G031', 'G032', 'G033', 'G046', 'G047'],
}

test('every intent rule and golden example has a verified delivery path', t => {
  const covered = new Set()
  function verifyCases(rule, ids, path, expected) {
    assert.ok(Array.isArray(ids) && ids.length > 0, `${path} needs a golden example`)
    assert.equal(new Set(ids).size, ids.length, `${path} duplicates a golden example`)
    const probe = t.mock.method(rule, 'matches')
    for (const id of ids) {
      assert.ok(Object.hasOwn(goldenCases, id), `${path} references ${id}`)
      const { prompt, options } = goldenCases[id]
      probe.mock.resetCalls()
      resolveArtifactDeliveryTargets(prompt, options)
      assert.ok(probe.mock.calls.some(call => call.result === expected), `${id} missed ${path}`)
      covered.add(id)
    }
    probe.mock.restore()
  }

  for (const [scope, rules] of Object.entries(artifactIntentRules)) {
    for (const rule of rules) {
      verifyCases(rule, rule.cases, `${scope}.${rule.name}`, true)
    }
  }
  // With first-match evaluation, a false final predicate proves fallthrough.
  for (const [scope, ids] of Object.entries(fallbackCases)) {
    verifyCases(artifactIntentRules[scope].at(-1), ids, `${scope} fallback`, false)
  }
  assert.deepEqual(covered, new Set(Object.keys(goldenCases)))
})
