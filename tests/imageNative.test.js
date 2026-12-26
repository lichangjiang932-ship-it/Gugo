import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import sharp from 'sharp'

import { processImage } from '../server/adapters/imageNative.js'

test('native image worker reports metadata, transforms to another format, and rejects GIF quality', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-image-native-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const inputPath = path.join(root, 'input.png')
  const outputPath = path.join(root, 'output.jpg')
  await sharp({ create: { width: 3, height: 2, channels: 3, background: { r: 220, g: 40, b: 40 } } }).png().toFile(inputPath)

  const info = await processImage('imageInfo', { maxPixels: 10_000, inputPath, options: {}, format: null, tempPath: null })
  assert.equal(info.format, 'png')
  assert.equal(info.width, 3)
  assert.equal(info.height, 2)

  const transformed = await processImage('imageTransform', {
    maxPixels: 10_000,
    inputPath,
    options: { rotate: 90, resize: { width: 2, height: 2, fit: 'fill' } },
    format: 'jpeg',
    tempPath: outputPath,
  })
  assert.equal(transformed.format, 'jpeg')
  assert.equal(transformed.width, 2)
  assert.equal(transformed.height, 2)
  assert.ok(fs.statSync(outputPath).size > 0)

  await assert.rejects(
    () => processImage('imageTransform', {
      maxPixels: 10_000,
      inputPath,
      options: { quality: 80 },
      format: 'gif',
      tempPath: path.join(root, 'output.gif'),
    }),
    (error) => error?.code === 'IMAGE_QUALITY_UNSUPPORTED' && error?.statusCode === 400,
  )
})
