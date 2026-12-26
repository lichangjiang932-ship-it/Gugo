import path from 'node:path'
import { GENERATED_ARTIFACT_TYPE } from '../../../utils/artifactToolPolicy.js'
import { readDeliverySource } from '../deliverySource.js'
import { attachVisionFeedback, resolveVisionFeedbackMaxBytes } from './constants.js'
import {
  markSideEffectOutcomeKnownFailed,
} from '../../sideEffectFailureMarker.js'
import { nativePptxPreflightResult } from '../../pptxPreflightResult.js'

export function isGeneratedArtifactTool(name) {
  return typeof name === 'string' && Object.hasOwn(GENERATED_ARTIFACT_TYPE, name)
}

async function executeRenderedPdfPages({
  name,
  args,
  job,
  step,
  signal,
  requiresLocalArtifactDelivery,
  toolDispatch = null,
}) {
  const replacing = Boolean(String(args?.replace_artifact_id || '').trim())
  const stagedPages = []
  let feedbackBuffer = null
  let rendered
  const dispatchPdf = toolDispatch?.dispatchPdfTool
  if (typeof dispatchPdf !== 'function') {
    throw Object.assign(new TypeError('Host tool dispatch capability dispatchPdfTool is required'), {
      code: 'TOOL_DISPATCH_UNAVAILABLE',
      retryable: false,
    })
  }
  try {
    rendered = await dispatchPdf(name, args || {}, {
      userId: job?.userId || null,
      signal,
      onRenderPage(page, buffer, { input, renderedPageCount }) {
        if (replacing && renderedPageCount !== 1) {
          throw toolDispatch.artifactReplacementError(
            'artifact_replacement_requires_single_page',
            'Replacing one existing image requires exactly one rendered PDF page.',
          )
        }
        const inputName = path.basename(String(input || args?.input || 'document.pdf'))
        const baseTitle = String(args?.title || path.parse(inputName).name || 'PDF-page').trim()
        const title = renderedPageCount === 1 && args?.title
          ? String(args.title)
          : `${baseTitle}-page-${page.page}`
        const artifact = toolDispatch.createImageArtifact({ title, buffer, mimeType: page.mimeType })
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
    toolDispatch.cleanupGeneratedArtifactBatch({ artifacts: stagedPages.map(({ artifact }) => artifact) })
    throw error
  }
  let publishedPages
  if (replacing) {
    const [{ page, artifact: stagedArtifact, args: pageArgs, extra }] = stagedPages
    const artifact = await toolDispatch.publishGeneratedArtifact({
      name, artifact: stagedArtifact, args: pageArgs, job, step, signal,
    })
    const delivery = toolDispatch.publishedArtifactResult({
      name, artifact, args: pageArgs, job, requiresLocalArtifactDelivery, extra,
    })
    publishedPages = [{ page, artifact, delivery }]
  } else {
    let deliveries
    try {
      deliveries = await toolDispatch.publishGeneratedArtifactBatch({
        name, entries: stagedPages, job, step, signal, requiresLocalArtifactDelivery,
      })
    } catch (error) {
      toolDispatch.cleanupGeneratedArtifactBatch({ artifacts: stagedPages.map(({ artifact }) => artifact) })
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

async function generateImageWithKnownFailure(userId, args, signal, toolDispatch) {
  try { return await toolDispatch.generateImage({ ...args, userId, signal }) } catch (error) {
    if (!toolDispatch.isUnsentImageGenerationError(error)) throw error
    if (error?.name === 'AbortError') throw markSideEffectOutcomeKnownFailed(error, { code: 'ABORT_ERR', message: 'Image request cancelled before send.' })
    const message = '图片生成请求未发送：服务未连接或请求在发出前被拒绝。'
    const failure = Object.assign(new Error(message, { cause: error }), { code: 'IMAGE_REQUEST_NOT_SENT', retryable: false })
    throw markSideEffectOutcomeKnownFailed(failure, {
      code: failure.code, message, causeCode: error?.cause?.code || error?.code,
    })
  }
}

function prepareOfficeArgsBeforeWrite(args, userId, extractPayload, toolDispatch) {
  try {
    const resolvedArgs = toolDispatch.resolveOfficeArtifactArgs(args, { userId })
    return { resolvedArgs, payload: extractPayload(resolvedArgs) }
  } catch (error) {
    throw markSideEffectOutcomeKnownFailed(error, {
      code: error?.code,
      message: error?.message,
      retryable: error?.retryable === true,
    })
  }
}

async function executeGeneratedImage({ name, args, job, step, signal, requiresLocalArtifactDelivery, toolDispatch }) {
  const generated = await generateImageWithKnownFailure(job.userId, args, signal, toolDispatch)
  const generatedArtifact = toolDispatch.createImageArtifact({
    title: args.title || args.prompt,
    buffer: generated.buffer,
    mimeType: generated.mimeType,
  })
  const artifact = await toolDispatch.publishGeneratedArtifact({ name, artifact: generatedArtifact, args, job, step, signal })
  return await attachVisionFeedback({
    name,
    buffer: generated.buffer,
    result: toolDispatch.publishedArtifactResult({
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

export async function executeGeneratedArtifactTool({
  name,
  args,
  job,
  step,
  signal,
  requiresLocalArtifactDelivery,
  toolCallId,
  deliverySource,
  toolDispatch = null,
}) {
  if (!toolDispatch || typeof toolDispatch !== 'object') {
    throw Object.assign(new TypeError('Host tool dispatch capability is required for generated artifact execution'), {
      code: 'TOOL_DISPATCH_UNAVAILABLE', retryable: false,
    })
  }
  if (name === 'generate_image') {
    return executeGeneratedImage({ name, args, job, step, signal, requiresLocalArtifactDelivery, toolDispatch })
  }
  if (name === 'render_pdf_pages') {
    return executeRenderedPdfPages({
      name, args, job, step, signal, requiresLocalArtifactDelivery, toolDispatch,
    })
  }
  if (name === 'create_pptx') {
    const { resolvedArgs, payload: slides } = prepareOfficeArgsBeforeWrite(
      args, job?.userId || null, toolDispatch.pptxSlidesFromArtifactArgs, toolDispatch,
    )
    let generatedArtifact
    try {
      generatedArtifact = await toolDispatch.createPptx({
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
    const artifact = await toolDispatch.publishGeneratedArtifact({ name, artifact: generatedArtifact, args: resolvedArgs, job, step, signal })
    return toolDispatch.publishedArtifactResult({ name, artifact, args: resolvedArgs, job, requiresLocalArtifactDelivery })
  }
  if (name === 'create_docx') {
    const { resolvedArgs, payload: paragraphs } = prepareOfficeArgsBeforeWrite(
      args, job?.userId || null, toolDispatch.docxParagraphsFromArtifactArgs, toolDispatch,
    )
    const generatedArtifact = await toolDispatch.createDocx({
      title: resolvedArgs.title,
      paragraphs,
      images: resolvedArgs._officeImages,
      userId: job?.userId || null,
    })
    const artifact = await toolDispatch.publishGeneratedArtifact({ name, artifact: generatedArtifact, args: resolvedArgs, job, step, signal })
    return toolDispatch.publishedArtifactResult({ name, artifact, args: resolvedArgs, job, requiresLocalArtifactDelivery })
  }
  if (name === 'create_xlsx') {
    const { resolvedArgs, payload: sheets } = prepareOfficeArgsBeforeWrite(
      args, job?.userId || null, toolDispatch.xlsxSheetsFromArtifactArgs, toolDispatch,
    )
    const generatedArtifact = await toolDispatch.createXlsx({
      title: resolvedArgs.title,
      sheets,
      images: resolvedArgs._officeImages,
      userId: job?.userId || null,
    })
    const artifact = await toolDispatch.publishGeneratedArtifact({ name, artifact: generatedArtifact, args: resolvedArgs, job, step, signal })
    return toolDispatch.publishedArtifactResult({ name, artifact, args: resolvedArgs, job, requiresLocalArtifactDelivery })
  }
  if (name === 'create_pdf') {
    const { resolvedArgs, payload: blocks } = prepareOfficeArgsBeforeWrite(
      args, job?.userId || null, toolDispatch.pdfBlocksFromArtifactArgs, toolDispatch,
    )
    const generatedArtifact = await toolDispatch.createPdf({
      title: resolvedArgs.title,
      blocks,
      images: resolvedArgs._officeImages,
      userId: job?.userId || null,
    })
    const artifact = await toolDispatch.publishGeneratedArtifact({ name, artifact: generatedArtifact, args: resolvedArgs, job, step, signal })
    return toolDispatch.publishedArtifactResult({ name, artifact, args: resolvedArgs, job, requiresLocalArtifactDelivery })
  }
  if (name === 'create_html_app') {
    let resolvedArgs
    let generatedArtifact
    try {
      const input = await readDeliverySource(args,deliverySource,job,toolDispatch.readDeliveryInput,signal)
      resolvedArgs = await toolDispatch.resolveHtmlArtifactArgs(input, {
        userId: job?.userId || null,
        prompt: job?.userPrompt || job?.prompt || '',
      })
      generatedArtifact = toolDispatch.createHtmlArtifact({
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
    const artifact = await toolDispatch.publishGeneratedArtifact({ name, artifact: generatedArtifact, args: resolvedArgs, job, step, signal })
    return toolDispatch.publishedArtifactResult({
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
