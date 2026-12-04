const IMAGE_MIME = /^image[/](?:png|jpe?g|webp|gif)$/u
const MAX_IMAGES = 4
const MAX_IMAGE_BYTES = 10 * 1024 * 1024

/** MCP media stays one-request-only; never persist opaque data in tool receipts. */
export function splitMcpToolImages(result) {
  if (!Array.isArray(result?.content) || !result.content.some(part => part?.type === 'image')) return null
  const images = []
  let bytes = 0
  const content = result.content.map(part => {
    if (part?.type !== 'image') return part
    const mimeType = String(part.mimeType || '').toLowerCase()
    const data = typeof part.data === 'string' ? part.data.trim() : ''
    const allowed = result.ok !== false && result.isError !== true && IMAGE_MIME.test(mimeType)
      && images.length < MAX_IMAGES && data.length <= Math.ceil(MAX_IMAGE_BYTES / 3) * 4
      && data.length > 0 && /^[A-Za-z0-9+/]*={0,2}$/u.test(data)
    let decodedBytes = 0
    if (allowed) {
      const decoded = Buffer.from(data, 'base64')
      if (decoded.toString('base64').replace(/=+$/u, '') === data.replace(/=+$/u, '')) decodedBytes = decoded.length
    }
    if (!decodedBytes || bytes + decodedBytes > MAX_IMAGE_BYTES) return { type: 'image', mimeType, omitted: true }
    bytes += decodedBytes
    images.push({ mimeType, data })
    return { type: 'image', mimeType, captured: true, bytes: decodedBytes }
  })
  return { compactResult: { ...result, content }, images }
}
