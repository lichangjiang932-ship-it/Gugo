import fs from 'node:fs'
import path from 'node:path'
import { readFileTool, resolveForFileTool } from '../adapters/fsShellTools.js'
import { MAX_HTML_ARTIFACT_BYTES } from './htmlArtifactFormat.js'
import { resolveOfficeArtifactImageInputs } from './officeArtifactImages.js'
import { getManagedAttachment } from './managedAttachmentStore.js'
import { htmlArtifactAssetIds, htmlArtifactVisibleImageAssetIds } from './htmlArtifactAssets.js'

export const HTML_ATTACHMENT_URI = /attachment:\/\/([a-zA-Z0-9][a-zA-Z0-9_-]{7,127})/g
export const HTML_INLINE_IMAGE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
])
export const HTML_MEDIA_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.bmp'])
export const COMPLETE_HTML_MEDIA_COLLECTION = /(?:(?:所有|全部|每(?:一|个|张)|确保)[\s\S]{0,40}(?:jpe?g|png|webp|图片|照片|图像)|(?:jpe?g|png|webp|图片|照片|图像)[\s\S]{0,40}(?:所有|全部|每(?:一|个|张)|都被使用)|(?:all|every|each|entire)[\s\S]{0,40}(?:jpe?g|png|webp|images?|photos?))/i

export function htmlCollectionError(code, message, extra = {}) {
  const error = new Error(message)
  error.code = code
  error.retryable = true
  Object.assign(error, extra)
  return error
}

export function comparableLocalPath(filePath) {
  const normalized = path.normalize(String(filePath || ''))
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function requestedHtmlMediaExtensions(prompt = '') {
  const text = String(prompt || '')
  const extensions = new Set()
  if (/jpe?g/i.test(text)) {
    extensions.add('.jpg')
    extensions.add('.jpeg')
  }
  if (/\bpng\b/i.test(text)) extensions.add('.png')
  if (/\bwebp\b/i.test(text)) extensions.add('.webp')
  if (/\bavif\b/i.test(text)) extensions.add('.avif')
  if (extensions.size > 0) return extensions
  return new Set(HTML_MEDIA_EXTENSIONS)
}

export function collectHtmlMediaFiles(rootPath, { extensions, recursive = true, limit = 500 } = {}) {
  const files = []
  const pending = [fs.realpathSync(rootPath)]
  while (pending.length > 0) {
    const directory = pending.shift()
    const entries = fs.readdirSync(directory, { withFileTypes: true })
      .sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true }))
    for (const entry of entries) {
      const candidate = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        if (recursive) pending.push(candidate)
        continue
      }
      if (!entry.isFile() || !extensions.has(path.extname(entry.name).toLowerCase())) continue
      files.push(fs.realpathSync(candidate))
      if (files.length > limit) {
        throw htmlCollectionError(
          'HTML_MEDIA_COLLECTION_TOO_LARGE',
          `The requested media collection contains more than ${limit} supported files. Split the gallery into smaller deliverables.`,
        )
      }
    }
  }
  return files
}

export function attachmentUriOccurrences(source, uri) {
  let count = 0
  let offset = 0
  while ((offset = source.indexOf(uri, offset)) !== -1) {
    count += 1
    offset += uri.length
  }
  return count
}

export function predictedInlineBytes(source, uri, attachment, mimeType) {
  const occurrences = attachmentUriOccurrences(source, uri)
  const encodedBytes = Math.ceil(Number(attachment.size || 0) / 3) * 4
  const dataUriBytes = Buffer.byteLength(`data:${mimeType};base64,`, 'utf8') + encodedBytes
  return Buffer.byteLength(source, 'utf8')
    - (Buffer.byteLength(uri, 'utf8') * occurrences)
    + (dataUriBytes * occurrences)
}

export async function inlineHtmlAttachmentUris(value, { userId } = {}) {
  const source = String(value || '')
  const attachmentIds = [...new Set([...source.matchAll(HTML_ATTACHMENT_URI)].map((match) => match[1]))]
  let resolved = source
  for (const attachmentId of attachmentIds) {
    const attachment = getManagedAttachment({ userId, id: attachmentId })
    if (!attachment || attachment.status !== 'ready') {
      throw new Error('html references an attachment that is unavailable or not owned by the current user')
    }
    const mimeType = String(attachment.mimeType || '').split(';', 1)[0].trim().toLowerCase()
    if (!HTML_INLINE_IMAGE_MIMES.has(mimeType)) {
      throw new Error('html attachment references must point to a supported raster image')
    }
    const uri = `attachment://${attachmentId}`
    if (predictedInlineBytes(resolved, uri, attachment, mimeType) > MAX_HTML_ARTIFACT_BYTES) {
      throw new Error('html attachment is too large to inline; resize or compress the image first')
    }
    const bytes = await fs.promises.readFile(attachment.fullPath)
    const dataUri = `data:${mimeType};base64,${bytes.toString('base64')}`
    resolved = resolved.replaceAll(uri, dataUri)
    if (Buffer.byteLength(resolved, 'utf8') > MAX_HTML_ARTIFACT_BYTES) {
      throw new Error('html attachment is too large to inline; resize or compress the image first')
    }
  }
  return resolved
}

export { readFileTool as readDeliveryInput }

export async function resolveHtmlArtifactArgs(args = {}, { userId, prompt = '' } = {}) {
  const resolved = { ...args }
  if (typeof resolved.html === 'string') {
    resolved.html = await inlineHtmlAttachmentUris(resolved.html, { userId })
  }
  if (resolved.files && typeof resolved.files === 'object' && !Array.isArray(resolved.files)) {
    resolved.files = Object.fromEntries(await Promise.all(Object.entries(resolved.files).map(async ([name, content]) => [
      name,
      typeof content === 'string' ? await inlineHtmlAttachmentUris(content, { userId }) : content,
    ])))
  }
  const markerSource = [resolved.html, ...Object.values(resolved.files || {})]
    .filter((value) => typeof value === 'string')
    .join('\n')
  const assetIds = htmlArtifactAssetIds(markerSource)
  const visibleImageAssetIds = new Set(htmlArtifactVisibleImageAssetIds(markerSource))
  const referenced = new Set(assetIds)
  const seen = new Set()
  const sources = []
  for (const entry of Array.isArray(resolved.assets) ? resolved.assets : []) {
    const id = String(entry?.id || '').trim()
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) throw new Error('invalid HTML asset id')
    if (seen.has(id)) throw new Error(`duplicate HTML asset id: ${id}`)
    if (!referenced.has(id)) throw new Error(`HTML asset is declared but not referenced: ${id}`)
    seen.add(id)
    const rawPath = String(entry?.path || '').trim()
    if (!rawPath) continue
    const source = resolveForFileTool(rawPath, { userId })
    sources.push({ id, sourcePath: source.fullPath })
  }
  const completeCollectionRequested = COMPLETE_HTML_MEDIA_COLLECTION.test(String(prompt || ''))
  const collection = resolved.asset_collection && typeof resolved.asset_collection === 'object'
    ? resolved.asset_collection
    : null
  if (completeCollectionRequested && !collection?.directory) {
    throw htmlCollectionError(
      'HTML_MEDIA_COLLECTION_REQUIRED',
      'The user requested every image from a directory. Set asset_collection.directory, declare every returned file in assets, and reference every asset with gugo-asset://<id>.',
    )
  }
  let collectionCount = 0
  if (collection?.directory) {
    let directory
    try {
      directory = resolveForFileTool(String(collection.directory), { userId })
    } catch (cause) {
      throw htmlCollectionError(
        'HTML_MEDIA_COLLECTION_UNAVAILABLE',
        `asset_collection.directory is unavailable: ${cause?.message || cause}`,
      )
    }
    if (!fs.statSync(directory.fullPath).isDirectory()) {
      throw htmlCollectionError('HTML_MEDIA_COLLECTION_NOT_DIRECTORY', 'asset_collection.directory must reference a readable directory.')
    }
    const extensions = completeCollectionRequested
      ? requestedHtmlMediaExtensions(prompt)
      : new Set((Array.isArray(collection.extensions) ? collection.extensions : [])
          .map((extension) => `.${String(extension || '').replace(/^\./, '').toLowerCase()}`)
          .filter((extension) => HTML_MEDIA_EXTENSIONS.has(extension)))
    const requiredFiles = collectHtmlMediaFiles(directory.fullPath, {
      extensions: extensions.size > 0 ? extensions : new Set(HTML_MEDIA_EXTENSIONS),
      recursive: collection.recursive !== false,
    })
    if (completeCollectionRequested && requiredFiles.length === 0) {
      throw htmlCollectionError('HTML_MEDIA_COLLECTION_EMPTY', 'No requested image files were found in asset_collection.directory.')
    }
    const providedPaths = new Set(sources.map(({ sourcePath }) => comparableLocalPath(sourcePath)))
    const missingFiles = requiredFiles.filter((filePath) => !providedPaths.has(comparableLocalPath(filePath)))
    if (missingFiles.length > 0) {
      throw htmlCollectionError(
        'HTML_MEDIA_COLLECTION_INCOMPLETE',
        `The HTML media collection is incomplete: ${missingFiles.length} of ${requiredFiles.length} required files are missing from assets. Missing examples: ${missingFiles.slice(0, 20).map((filePath) => path.basename(filePath)).join(', ')}.`,
        { missingCount: missingFiles.length, requiredCount: requiredFiles.length },
      )
    }
    if (completeCollectionRequested) {
      const requiredPaths = new Set(requiredFiles.map(comparableLocalPath))
      const hiddenSources = sources.filter(({ id, sourcePath }) => (
        requiredPaths.has(comparableLocalPath(sourcePath)) && !visibleImageAssetIds.has(id)
      ))
      if (hiddenSources.length > 0) {
        throw htmlCollectionError(
          'HTML_MEDIA_COLLECTION_NOT_VISIBLE',
          `The HTML media collection is not visibly rendered: ${hiddenSources.length} of ${requiredFiles.length} required images are hidden or only referenced outside a visible image slot. Hidden examples: ${hiddenSources.slice(0, 20).map(({ sourcePath }) => path.basename(sourcePath)).join(', ')}.`,
          { hiddenCount: hiddenSources.length, requiredCount: requiredFiles.length },
        )
      }
    }
    collectionCount = requiredFiles.length
  }
  resolved.assets = assetIds.map((id) => ({ id }))
  delete resolved.asset_collection
  Object.defineProperty(resolved, '_htmlAssetIds', { value: assetIds, enumerable: false })
  Object.defineProperty(resolved, '_htmlAssetSources', { value: sources, enumerable: false })
  Object.defineProperty(resolved, '_htmlCollectionCount', { value: collectionCount, enumerable: false })
  return resolved
}

export function resolveOfficeArtifactArgs(args = {}, { userId } = {}) {
  const resolved = { ...args }
  const images = resolveOfficeArtifactImageInputs(Array.isArray(args.images) ? args.images : [], { userId })
  Object.defineProperty(resolved, '_officeImages', { value: images, enumerable: false })
  return resolved
}
