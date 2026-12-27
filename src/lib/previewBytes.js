// Check both the declared length and the bytes actually delivered, including
// responses without a Content-Length and transparently decompressed downloads.
export async function readPreviewBytes(response, limit, tooLarge, signal) {
  const cancel = async target => {
    try { await target?.cancel?.() } catch { /* retain the caller's error */ }
  }
  if (signal?.aborted) { await cancel(response.body); signal.throwIfAborted() }
  if (Number(response.headers?.get?.('content-length')) > limit) {
    await cancel(response.body)
    throw tooLarge()
  }
  if (!response.body?.getReader) {
    const bytes = new Uint8Array(await response.arrayBuffer())
    signal?.throwIfAborted()
    if (bytes.length > limit) throw tooLarge()
    return bytes
  }
  const reader = response.body.getReader()
  const chunks = []
  let length = 0
  const abort = () => { void cancel(reader) }
  signal?.addEventListener('abort', abort, { once: true })
  try {
    signal?.throwIfAborted()
    while (true) {
      const { done, value } = await reader.read()
      signal?.throwIfAborted()
      if (done) break
      length += value.byteLength
      if (length > limit) throw tooLarge()
      chunks.push(value)
    }
    const result = new Uint8Array(length)
    let offset = 0
    for (const chunk of chunks) {
      result.set(chunk, offset)
      offset += chunk.byteLength
    }
    return result
  } catch (error) {
    await cancel(reader)
    throw error
  } finally {
    signal?.removeEventListener('abort', abort)
    reader.releaseLock()
  }
}
