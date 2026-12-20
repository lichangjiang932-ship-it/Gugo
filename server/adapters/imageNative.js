import sharp from 'sharp'

function createPipeline(inputPath, maxPixels) {
  return sharp(inputPath, {
    failOn: 'error',
    limitInputPixels: maxPixels,
    sequentialRead: true,
  })
}

function applyFormat(pipeline, format, quality) {
  const options = quality == null ? {} : { quality }
  if (format === 'jpeg') return pipeline.jpeg(options)
  if (format === 'png') return pipeline.png(options)
  if (format === 'webp') return pipeline.webp(options)
  if (format === 'avif') return pipeline.avif(options)
  if (format === 'tiff') return pipeline.tiff(options)
  if (format === 'gif') {
    if (quality != null) {
      throw Object.assign(new Error('GIF 输出不支持 quality 参数'), { statusCode: 400, code: 'IMAGE_QUALITY_UNSUPPORTED' })
    }
    return pipeline.gif()
  }
  throw new Error('Unsupported output format')
}

export async function processImage(operation, { maxPixels, inputPath, options, format, tempPath }) {
  sharp.cache(false)
  sharp.concurrency(1)
  const pipeline = createPipeline(inputPath, maxPixels)
  try {
    if (operation === 'imageInfo') {
      const metadata = await pipeline.metadata()
      return Object.fromEntries(Object.entries(metadata).filter(([, value]) => !Buffer.isBuffer(value)))
    }
    if (options.rotate != null && options.rotate !== 0) pipeline.rotate(options.rotate)
    if (options.flip) pipeline.flip()
    if (options.flop) pipeline.flop()
    if (options.crop) pipeline.extract(options.crop)
    if (options.resize) pipeline.resize(options.resize.width, options.resize.height, {
      fit: options.resize.fit,
      position: options.resize.position,
      withoutEnlargement: options.resize.withoutEnlargement,
    })
    if (options.grayscale) pipeline.grayscale()
    if (options.blur) options.blur === true ? pipeline.blur() : pipeline.blur(options.blur)
    if (options.sharpen) options.sharpen === true ? pipeline.sharpen() : pipeline.sharpen(options.sharpen)
    if (options.normalize) pipeline.normalize()
    applyFormat(pipeline, format, options.quality)

    return await pipeline.toFile(tempPath)
  } finally {
    pipeline.destroy()
  }
}
