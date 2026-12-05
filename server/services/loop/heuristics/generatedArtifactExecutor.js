import fs from 'node:fs'
import path from 'node:path'
import {
  createDocx,
  createHtmlArtifact,
  createImageArtifact,
  createPdf,
  createPptx,
  createXlsx,
} from '../../artifactGen.js'
import {
  dispatchPdfTool,
} from '../../../adapters/pdfTools.js'
import {
  generateImage,
  isUnsentImageGenerationError,
} from '../../mediaModelService.js'
import {
  artifactReplacementError,
  cleanupGeneratedArtifactBatch,
  docxParagraphsFromArtifactArgs,
  pdfBlocksFromArtifactArgs,
  pptxSlidesFromArtifactArgs,
  publishGeneratedArtifact,
  publishGeneratedArtifactBatch,
  publishedArtifactResult,
  xlsxSheetsFromArtifactArgs,
} from './artifactPublishing.js'
import {
  resolveHtmlArtifactArgs,
  resolveOfficeArtifactArgs,
} from './htmlArtifactInput.js'
import {
  markSideEffectOutcomeKnownFailed,
} from '../sideEffectExecution.js'
import { nativePptxPreflightResult } from '../../pptxPreflightResult.js'

const GENERATED_ARTIFACT_TOOL_NAMES = new Set([
  'generate_image',
  'render_pdf_pages',
  'create_pptx',
  'create_docx',
  'create_xlsx',
  'create_pdf',
  'create_html_app',
])

export function isGeneratedArtifactTool(name) {
  return GENERATED_ARTIFACT_TOOL_NAMES.has(name)
}

async function executeRenderedPdfPages({
  name,
  args,
  job,
  step,
  signal,
  requiresLocalArtifactDelivery,
}) {
  const rendered = await dispatchPdfTool(name, args || {}, {
    userId: job?.userId || null,
    signal,
  })
  if (String(args?.replace_artifact_id || '').trim() && rendered.pages.length !== 1) {
    throw artifactReplacementError(
      'artifact_replacement_requires_single_page',
      'Replacing one existing image requires exactly one rendered PDF page.',
    )
  }
  const inputName = path.basename(String(rendered.input || args?.input || 'document.pdf'))
  const baseTitle = String(args?.title || path.parse(inputName).name || 'PDF-page').trim()
  const stagedPages = []
  try {
    for (const page of rendered.pages) {
      const pageTitle = rendered.pages.length === 1 && args?.title
        ? String(args.title)
        : `${baseTitle}-page-${page.page}`
      const pageArgs = { ...args, title: pageTitle, pages: [page.page] }
      const artifact = createImageArtifact({
        title: pageTitle,
        buffer: page.buffer,
        mimeType: page.mimeType,
      })
      stagedPages.push({
        page,
        artifact,
        args: pageArgs,
        extra: {
          page: page.page, width: page.width, height: page.height,
          dpi: page.dpi, imageMime: page.mimeType,
        },
      })
    }
  } catch (error) {
    cleanupGeneratedArtifactBatch({ artifacts: stagedPages.map(({ artifact }) => artifact) })
    throw error
  }
  let publishedPages
  if (String(args?.replace_artifact_id || '').trim()) {
    const [{ page, artifact: stagedArtifact, args: pageArgs, extra }] = stagedPages
    const artifact = await publishGeneratedArtifact({
      name, artifact: stagedArtifact, args: pageArgs, job, step,
    })
    const delivery = publishedArtifactResult({
      name, artifact, args: pageArgs, job, requiresLocalArtifactDelivery, extra,
    })
    publishedPages = [{ page, artifact, delivery }]
  } else {
    let deliveries
    try {
      deliveries = await publishGeneratedArtifactBatch({
        name, entries: stagedPages, job, step, requiresLocalArtifactDelivery,
      })
    } catch (error) {
      cleanupGeneratedArtifactBatch({ artifacts: stagedPages.map(({ artifact }) => artifact) })
      throw error
    }
    publishedPages = stagedPages.map(({ page, artifact }, index) => ({
      page, artifact, delivery: deliveries[index],
    }))
  }
  const artifacts = publishedPages.map(({ page, artifact, delivery }) => ({
    id: artifact.id,
    artifactId: artifact.id,
    filename: artifact.filename,
    url: artifact.url,
    type: artifact.type,
    page: page.page,
    width: page.width,
    height: page.height,
    dpi: page.dpi,
    mimeType: page.mimeType,
    replaced: artifact.replaced === true,
    deliveryStatus: delivery.deliveryStatus,
    ...(delivery.path ? { path: delivery.path, localPath: delivery.localPath } : {}),
  }))
  const failedDelivery = publishedPages.find(({ delivery }) => delivery.ok !== true)?.delivery
  const result = {
    ok: !failedDelivery,
    ...(failedDelivery
      ? { code: failedDelivery.code, error: failedDelivery.error, retryable: false }
      : {}),
    artifactId: artifacts[0]?.id || null,
    artifactIds: artifacts.map((artifact) => artifact.id),
    artifacts,
    input: rendered.input,
    pageCount: rendered.pageCount,
    renderedPageCount: rendered.renderedPageCount,
    pages: artifacts,
    format: rendered.format,
    dpi: rendered.dpi,
    imageMime: rendered.mimeType,
    totalBytes: rendered.totalBytes,
  }
  return attachVisionFeedback({
    name,
    result,
    buffer: publishedPages[0]?.page?.buffer || null,
  })
}

async function generateImageWithKnownFailure(userId, args, signal) {
  try { return await generateImage({ ...args, userId, signal }) } catch (error) {
    if (!isUnsentImageGenerationError(error)) throw error
    if (error?.name === 'AbortError') throw markSideEffectOutcomeKnownFailed(error, { code: 'ABORT_ERR', message: 'Image request cancelled before send.' })
    const message = '图片生成请求未发送：服务未连接或请求在发出前被拒绝。'
    const failure = Object.assign(new Error(message, { cause: error }), { code: 'IMAGE_REQUEST_NOT_SENT', retryable: false })
    throw markSideEffectOutcomeKnownFailed(failure, {
      code: failure.code, message, causeCode: error?.cause?.code || error?.code,
    })
  }
}

function prepareOfficeArgsBeforeWrite(args, userId, extractPayload) {
  try {
    const resolvedArgs = resolveOfficeArtifactArgs(args, { userId })
    return { resolvedArgs, payload: extractPayload(resolvedArgs) }
  } catch (error) {
    throw markSideEffectOutcomeKnownFailed(error, {
      code: error?.code,
      message: error?.message,
      retryable: error?.retryable === true,
    })
  }
}

export async function executeGeneratedArtifactTool({
  name,
  args,
  job,
  step,
  signal,
  requiresLocalArtifactDelivery,
  toolCallId,
}) {
  if (name === 'generate_image') {
    const generated = await generateImageWithKnownFailure(job.userId, args, signal)
    const generatedArtifact = createImageArtifact({
      title: args.title || args.prompt,
      buffer: generated.buffer,
      mimeType: generated.mimeType,
    })
    const artifact = await publishGeneratedArtifact({ name, artifact: generatedArtifact, args, job, step })
    return await attachVisionFeedback({
      name,
      buffer: generated.buffer,
      result: publishedArtifactResult({
        name,
        artifact,
        args,
        job,
        requiresLocalArtifactDelivery,
        extra: {
          revisedPrompt: generated.revisedPrompt,
          imageMime: generated.mimeType,
        },
      }),
    })
  }
  if (name === 'render_pdf_pages') {
    return executeRenderedPdfPages({
      name, args, job, step, signal, requiresLocalArtifactDelivery,
    })
  }
  if (name === 'create_pptx') {
    const { resolvedArgs, payload: slides } = prepareOfficeArgsBeforeWrite(
      args, job?.userId || null, pptxSlidesFromArtifactArgs,
    )
    let generatedArtifact
    try {
      generatedArtifact = await createPptx({
        title: resolvedArgs.title,
        subtitle: resolvedArgs.subtitle,
        theme: resolvedArgs.theme,
        design: resolvedArgs.design,
        brand: resolvedArgs.brand,
        slides,
        images: resolvedArgs._officeImages,
        userId: job?.userId || null,
      })
    } catch (error) {
      const preflight = nativePptxPreflightResult(error, args, toolCallId)
      if (preflight) {
        throw markSideEffectOutcomeKnownFailed(error, {
          code: preflight.code, retryable: true, message: preflight.error, hint: preflight.hint,
          metadata: { pptx_preflight: preflight.pptx_preflight },
        })
      }
      throw error
    }
    const artifact = await publishGeneratedArtifact({ name, artifact: generatedArtifact, args: resolvedArgs, job, step })
    return publishedArtifactResult({ name, artifact, args: resolvedArgs, job, requiresLocalArtifactDelivery })
  }
  if (name === 'create_docx') {
    const { resolvedArgs, payload: paragraphs } = prepareOfficeArgsBeforeWrite(
      args, job?.userId || null, docxParagraphsFromArtifactArgs,
    )
    const generatedArtifact = await createDocx({
      title: resolvedArgs.title,
      paragraphs,
      images: resolvedArgs._officeImages,
      userId: job?.userId || null,
    })
    const artifact = await publishGeneratedArtifact({ name, artifact: generatedArtifact, args: resolvedArgs, job, step })
    return publishedArtifactResult({ name, artifact, args: resolvedArgs, job, requiresLocalArtifactDelivery })
  }
  if (name === 'create_xlsx') {
    const { resolvedArgs, payload: sheets } = prepareOfficeArgsBeforeWrite(
      args, job?.userId || null, xlsxSheetsFromArtifactArgs,
    )
    const generatedArtifact = await createXlsx({
      title: resolvedArgs.title,
      sheets,
      images: resolvedArgs._officeImages,
      userId: job?.userId || null,
    })
    const artifact = await publishGeneratedArtifact({ name, artifact: generatedArtifact, args: resolvedArgs, job, step })
    return publishedArtifactResult({ name, artifact, args: resolvedArgs, job, requiresLocalArtifactDelivery })
  }
  if (name === 'create_pdf') {
    const { resolvedArgs, payload: blocks } = prepareOfficeArgsBeforeWrite(
      args, job?.userId || null, pdfBlocksFromArtifactArgs,
    )
    const generatedArtifact = await createPdf({
      title: resolvedArgs.title,
      blocks,
      images: resolvedArgs._officeImages,
      userId: job?.userId || null,
    })
    const artifact = await publishGeneratedArtifact({ name, artifact: generatedArtifact, args: resolvedArgs, job, step })
    return publishedArtifactResult({ name, artifact, args: resolvedArgs, job, requiresLocalArtifactDelivery })
  }
  if (name === 'create_html_app') {
    let resolvedArgs
    let generatedArtifact
    try {
      resolvedArgs = await resolveHtmlArtifactArgs(args, {
        userId: job?.userId || null,
        prompt: job?.userPrompt || job?.prompt || '',
      })
      generatedArtifact = createHtmlArtifact({
        title: resolvedArgs.title,
        html: resolvedArgs.html,
        files: resolvedArgs.files,
        assetIds: resolvedArgs._htmlAssetIds,
      })
    } catch (error) {
      // resolveHtmlArtifactArgs and createHtmlArtifact validate completely
      // before createHtmlArtifact performs its single file write.
      throw markSideEffectOutcomeKnownFailed(error, {
        code: error?.code,
        retryable: error?.retryable === true,
      })
    }
    const artifact = await publishGeneratedArtifact({ name, artifact: generatedArtifact, args: resolvedArgs, job, step })
    return publishedArtifactResult({
      name,
      artifact,
      args: resolvedArgs,
      job,
      requiresLocalArtifactDelivery,
      extra: { mediaAssetCount: resolvedArgs._htmlCollectionCount || resolvedArgs._htmlAssetIds.length },
    })
  }
  throw new Error(`unsupported generated artifact tool: ${name}`)
}

export const VISION_FEEDBACK_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
export const VISION_FEEDBACK_FORMAT_MIMES = Object.freeze({
  jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif',
})
export const VISION_FEEDBACK_EXT_MIMES = Object.freeze({
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
})

export function resolveVisionFeedbackMaxBytes() {
  const raw = Number(process.env.VISION_FEEDBACK_MAX_BYTES)
  return Number.isInteger(raw) && raw > 0 ? raw : 2 * 1024 * 1024
}

export function visionFeedbackMime(name, result) {
  const explicit = String(result?.imageMime || result?.image?.mimeType || '').toLowerCase()
  if (VISION_FEEDBACK_MIMES.has(explicit)) return explicit
  if (name === 'image_transform') {
    return VISION_FEEDBACK_FORMAT_MIMES[String(result?.format || '').toLowerCase()] || null
  }
  const extension = path.extname(String(result?.fullPath || result?.output_path || result?.path || '')).toLowerCase()
  return VISION_FEEDBACK_EXT_MIMES[extension] || null
}

export function stripLocalInternalFields(result) {
  if (!result || typeof result !== 'object') return result
  if (!('fullPath' in result) && !('imageMime' in result)) return result
  const next = { ...result }
  delete next.fullPath
  delete next.imageMime
  return next
}

/** Attach a bounded base64 image so the model can visually verify tool output. */
export async function attachVisionFeedback({ name, result, buffer = null }) {
  if (result?.ok !== true) return result
  const mimeType = visionFeedbackMime(name, result)
  if (!mimeType || !VISION_FEEDBACK_MIMES.has(mimeType)) return stripLocalInternalFields(result)
  const maxBytes = resolveVisionFeedbackMaxBytes()
  let bytes = buffer
  if (!bytes && result?.fullPath) {
    try {
      const stat = await fs.promises.stat(result.fullPath)
      if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) return stripLocalInternalFields(result)
      bytes = await fs.promises.readFile(result.fullPath)
    } catch {
      return stripLocalInternalFields(result)
    }
  }
  const stripped = stripLocalInternalFields(result)
  if (!bytes || bytes.length <= 0 || bytes.length > maxBytes) return stripped
  return { ...stripped, image: { data: bytes.toString('base64'), mimeType, bytes: bytes.length } }
}
