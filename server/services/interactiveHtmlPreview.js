import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { assertToolPermitted } from '../adapters/fsShellSupport.js'
import { startInteractiveHtmlServer } from '../adapters/interactiveHtmlServer.js'
import { resolveForFileTool } from './fileToolPathPolicy.js'
import { isInside } from './localFileGrantIdentity.js'
import { getProjectDirectory } from './localFileAccessService.js'
import {
  createInteractiveHtmlSession, getLocalHtmlPreviewResource, revokeLocalHtmlPreviewSession,
} from './localHtmlPreviewService.js'
import {
  createArtifactHtmlPreviewSession, getArtifactHtmlPreviewDocument, getArtifactHtmlPreviewAsset,
  revokeArtifactHtmlPreviewSession,
} from './artifactHtmlPreviewService.js'

function invalidTarget() {
  return Object.assign(new Error('Select a local .html or .htm file inside the authorized project.'), {
    code: 'PREVIEW_HTML_PATH_INVALID', statusCode: 400,
  })
}

function localTarget(input, workspaceRoot) {
  if (/^[\\/]{2}/.test(input) || /[\0\r\n]/.test(input)) throw invalidTarget()
  const base = pathToFileURL(path.resolve(workspaceRoot) + path.sep)
  const url = path.isAbsolute(input)
    ? pathToFileURL(input)
    : new URL(input.replaceAll('\\', '/'), base)
  if (url.protocol !== 'file:' || url.host || !/\.html?$/i.test(url.pathname)) throw invalidTarget()
  const filePath = fileURLToPath(url)
  if (!isInside(workspaceRoot, filePath) || /^[\\/]{2}/.test(filePath)) throw invalidTarget()
  return { filePath, suffix: url.search + url.hash }
}

function localSource(input, userId, workspaceRoot) {
  assertToolPermitted(userId, 'read_file')
  const { filePath, suffix } = localTarget(input, workspaceRoot)
  const resolved = resolveForFileTool(filePath, { userId })
  const canonical = fs.realpathSync(resolved.fullPath)
  if (!isInside(fs.realpathSync(workspaceRoot), canonical) || !/\.html?$/i.test(canonical)) throw invalidTarget()
  const { ticket } = createInteractiveHtmlSession({ userId, filePath: canonical })
  return {
    entry: encodeURIComponent(path.basename(canonical)) + suffix,
    read(resourcePath) {
      assertToolPermitted(userId, 'read_file')
      return getLocalHtmlPreviewResource({ ticket, resourcePath })
    },
    revoke: () => revokeLocalHtmlPreviewSession({ userId, ticket }),
  }
}

function artifactSource(input, userId) {
  const artifactSelector = decodeURIComponent(input.slice('/api/artifacts/'.length))
  const { ticket } = createArtifactHtmlPreviewSession({ userId, artifactSelector })
  return {
    entry: 'index.html',
    read(resourcePath) {
      if (resourcePath === 'index.html') return getArtifactHtmlPreviewDocument({ ticket })
      if (!resourcePath.startsWith('assets/')) throw invalidTarget()
      return getArtifactHtmlPreviewAsset({ ticket, assetId: decodeURIComponent(resourcePath.slice(7)) })
    },
    revoke: () => revokeArtifactHtmlPreviewSession({ userId, ticket }),
  }
}

export async function openInteractiveHtml({ url, userId, workspaceRoot, signal, previewLifetime, onClose }) {
  const input = String(url || '').trim()
  const artifact = /^\/api\/artifacts\/[^/?#]+$/i.test(input)
  if (!artifact && (!/\.html?(?:[?#].*)?$/i.test(input) || /^https?:/i.test(input))) return null
  if (!userId) throw invalidTarget()
  signal?.throwIfAborted()
  previewLifetime?.throwIfAborted()
  const source = artifact
    ? artifactSource(input, userId)
    : localSource(input, userId, workspaceRoot || getProjectDirectory({ userId }))
  return startInteractiveHtmlServer({ ...source, signal, previewLifetime, onClose })
}
