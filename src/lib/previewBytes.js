// Check both the declared length and the bytes actually delivered, including
// responses without a Content-Length and transparently decompressed downloads.
export async function readPreviewBytes(response, limit, tooLarge, signal) {
  if (Number(response.headers?.get?.('content-length')) > limit) {
    await response.body?.cancel?.()
    throw tooLarge()
  }
  if (!response.body?.getReader) {
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.length > limit) throw tooLarge()
    return bytes
  }
  const reader = response.body.getReader()
  const chunks = []
  let length = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      signal?.throwIfAborted()
      if (done) break
      length += value.byteLength
      if (length > limit) {
        await reader.cancel()
        throw tooLarge()
      }
      chunks.push(value)
    }
    const result = new Uint8Array(length)
    let offset = 0
    for (const chunk of chunks) {
      result.set(chunk, offset)
      offset += chunk.byteLength
    }
    return result
  } finally {
    reader.releaseLock()
  }
}
