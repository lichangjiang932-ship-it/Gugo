function send(message) {
  return new Promise((resolve, reject) => {
    process.send(message, error => error ? reject(error) : resolve())
  })
}

async function readBytes(length) {
  const bytes = Buffer.allocUnsafeSlow(length)
  let offset = 0
  for await (const chunk of process.stdin) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  if (offset !== length) throw new Error('Incomplete worker input')
  return bytes
}

// One request per process. The entry point supplies only its own layer's operations.
export function servePdfImageWorker(run) {
  process.once('disconnect', () => process.exit(1))
  process.once('message', async ({ operation, args, length }) => {
    let response
    try {
      const bytes = await readBytes(length)
      response = { result: await run({ operation, args, bytes }, send) }
    } catch (error) {
      response = { error: { ...error, name: error.name, message: error.message } }
    }
    await send(response)
    process.exit(0)
  })
}
