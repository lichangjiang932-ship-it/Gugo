import path from 'node:path'
import { readDeliverySource } from '../deliverySource.js'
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
  readDeliveryInput,
  resolveHtmlArtifactArgs,
  resolveOfficeArtifactArgs,
} from './htmlArtifactInput.js'
import { attachVisionFeedback, resolveVisionFeedbackMaxBytes } from './constants.js'
import {
  markSideEffectOutcomeKnownFailed,
} from '../runtimeToolStop.js'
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
  const replacing = Boolean(String(args?.replace_artifact_id || '').trim())
  const stagedPages = []
  let feedbackBuffer = null
  let rendered
  try {
    rendered = await dispatchPdfTool(name, args || {}, {
      userId: job?.userId || null,
      signal,
      onRenderPage(page, buffer, { input, renderedPageCount }) {
        if (replacing && renderedPageCount !== 1) {
          throw artifactReplacementError(
            'artifact_replacement_requires_single_page',
            'Replacing one existing image requires exactly one rendered PDF page.',
          )
        }
        const inputName = path.basename(String(input || args?.input || 'document.pdf'))
        const baseTitle = String(args?.title || path.parse(inputName).name || 'PDF-page').trim()
        const title = renderedPageCount === 1 && args?.title
          ? String(args.title)
          : `${baseTitle}-page-${page.page}`
        const artifact = createImageArtifact({ title, buffer, mimeType: page.mimeType })
        if (!stagedPages.length && buffer.length <= resolveVisionFeedbackMaxBytes()) {
          feedbackBuffer = buffer
        }
        stagedPages.push({
          page,
          artifact,
          args: { ...args, title, pages: [page.page] },
          extra: {
            page: page.page, width: page.width, height: page.height,
            dpi: page.dpi, imageMime: page.mimeType,
          },
        })
      },
    })
  } catch (error) {
    cleanupGeneratedArtifactBatch({ artifacts: stagedPages.map(({ artifact }) => artifact) })
    throw error
  }
  let publishedPages
  if (replacing) {
    const [{ page, artifact: stagedArtifact, args: pageArgs, extra }] = stagedPages
    const artifact = await publishGeneratedArtifact({
      name, artifact: stagedArtifact, args: pageArgs, job, step, signal,
    })
    const delivery = publishedArtifactResult({
      name, artifact, args: pageArgs, job, requiresLocalArtifactDelivery, extra,
    })
    publishedPages = [{ page, artifact, delivery }]
  } else {
    let deliveries
    try {
      deliveries = await publishGeneratedArtifactBatch({
        name, entries: stagedPages, job, step, signal, requiresLocalArtifactDelivery,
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
    buffer: feedbackBuffer,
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
  deliverySource,
}) {
  if (name === 'generate_image') {
    const generated = await generateImageWithKnownFailure(job.userId, args, signal)
    const generatedArtifact = createImageArtifact({
      title: args.title || args.prompt,
      buffer: generated.buffer,
      mimeType: generated.mimeType,
    })
    const artifact = await publishGeneratedArtifact({ name, artifact: generatedArtifact, args, job, step, signal })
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
    const artifact = await publishGeneratedArtifact({ name, artifact: generatedArtifact, args: resolvedArgs, job, step, signal })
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
    const artifact = await publishGeneratedArtifact({ name, artifact: generatedArtifact, args: resolvedArgs, job, step, signal })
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
    const artifact = await publishGeneratedArtifact({ name, artifact: generatedArtifact, args: resolvedArgs, job, step, signal })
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
    const artifact = await publishGeneratedArtifact({ name, artifact: generatedArtifact, args: resolvedArgs, job, step, signal })
    return publishedArtifactResult({ name, artifact, args: resolvedArgs, job, requiresLocalArtifactDelivery })
  }
  if (name === 'create_html_app') {
    let resolvedArgs
    let generatedArtifact
    try {
      const input = await readDeliverySource(args,deliverySource,job,readDeliveryInput,signal)
      resolvedArgs = await resolveHtmlArtifactArgs(input, {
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
    const artifact = await publishGeneratedArtifact({ name, artifact: generatedArtifact, args: resolvedArgs, job, step, signal })
    return publishedArtifactResult({
      name,
      artifact,
      args: resolvedArgs,
      job,
      requiresLocalArtifactDelivery,
      extra: { mediaAssetCount: resolvedArgs._htmlCollectionCount || resolvedArgs._htmlAssetIds.length,
        ...(deliverySource && args.html === deliverySource.token
          ? deliverySource.existing ? { publishedFromExisting: true } : { publishedFromEdit: true }
          : {}) },
    })
  }
  throw new Error(`unsupported generated artifact tool: ${name}`)
}
