// @ts-check
export const MAX_DIMENSION = 32_768

export const RESIZE_FITS = new Set(['cover', 'contain', 'fill', 'inside', 'outside'])
export const RESIZE_POSITIONS = new Set([
  'center', 'top', 'right top', 'right', 'right bottom', 'bottom',
  'left bottom', 'left', 'left top', 'north', 'northeast', 'east',
  'southeast', 'south', 'southwest', 'west', 'northwest', 'centre',
  'entropy', 'attention',
])

/** @param {string} name @param {string} description @param {Record<string, unknown>} parameters */
function spec(name, description, parameters) {
  return { type: 'function', function: { name, description, parameters } }
}

const resizeSchema = {
  type: 'object',
  properties: {
    width: { type: 'integer', minimum: 1, maximum: MAX_DIMENSION },
    height: { type: 'integer', minimum: 1, maximum: MAX_DIMENSION },
    fit: { type: 'string', enum: [...RESIZE_FITS] },
    position: { type: 'string', enum: [...RESIZE_POSITIONS] },
    without_enlargement: { type: 'boolean' },
  },
  anyOf: [{ required: ['width'] }, { required: ['height'] }],
  additionalProperties: false,
}

const cropSchema = {
  type: 'object',
  properties: {
    left: { type: 'integer', minimum: 0 },
    top: { type: 'integer', minimum: 0 },
    width: { type: 'integer', minimum: 1, maximum: MAX_DIMENSION },
    height: { type: 'integer', minimum: 1, maximum: MAX_DIMENSION },
  },
  required: ['left', 'top', 'width', 'height'],
  additionalProperties: false,
}

export const IMAGE_TOOL_SPECS = Object.freeze([
  spec(
    'image_info',
    'Read image metadata from the workspace, an authorized local path, or attachment:// without loading the file through read_file.',
    {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Image path or attachment:// URI.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  ),
  spec(
    'image_transform',
    'Transform an image with bounded server-side processing. Supports crop, resize, rotate, flip/flop, grayscale, blur, sharpen, normalize, and format conversion. Output is written atomically and is never overwritten unless overwrite=true.',
    {
      type: 'object',
      properties: {
        input_path: { type: 'string', description: 'Source image path or attachment:// URI.' },
        output_path: { type: 'string', description: 'Authorized writable destination with a supported image extension.' },
        resize: resizeSchema,
        crop: cropSchema,
        rotate: { type: 'number', minimum: -360, maximum: 360 },
        flip: { type: 'boolean' },
        flop: { type: 'boolean' },
        grayscale: { type: 'boolean' },
        blur: { oneOf: [{ type: 'boolean' }, { type: 'number', minimum: 0.3, maximum: 1000 }] },
        sharpen: { oneOf: [{ type: 'boolean' }, { type: 'number', exclusiveMinimum: 0, maximum: 10000 }] },
        normalize: { type: 'boolean' },
        format: { type: 'string', enum: ['avif', 'gif', 'jpeg', 'jpg', 'png', 'tif', 'tiff', 'webp'] },
        quality: { type: 'integer', minimum: 1, maximum: 100 },
        overwrite: { type: 'boolean', default: false },
      },
      required: ['input_path', 'output_path'],
      additionalProperties: false,
    },
  ),
])
