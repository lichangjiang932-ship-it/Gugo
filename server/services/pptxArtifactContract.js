export const PPTX_LIMITS = Object.freeze({
  slides: 100,
  elements: 128,
  text: 16_000,
  bullets: 24,
  series: 20,
  points: 200,
  rows: 40,
  columns: 16,
  imageIndex: 50,
  minFontSize: 8,
  maxFontSize: 120,
  maxDimension: 30,
})

const COLOR = Object.freeze({ type: 'string', pattern: '^#?[0-9a-fA-F]{6}$' })
const FONT = Object.freeze({ type: 'string', minLength: 1, maxLength: 100 })
const FONT_SIZE = Object.freeze({
  type: 'number', minimum: PPTX_LIMITS.minFontSize, maximum: PPTX_LIMITS.maxFontSize,
})
const TEXT = Object.freeze({ type: 'string', maxLength: PPTX_LIMITS.text })
const LABEL = Object.freeze({ type: 'string', maxLength: 500 })
const FRACTION = Object.freeze({ type: 'number', minimum: 0, maximum: 1 })
const EXTENT = Object.freeze({ type: 'number', exclusiveMinimum: 0, maximum: 1 })

export const PPTX_DESIGN_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  description: 'Author this directly from the user request; do not ask the user to configure it. Exact requested colors, fonts, proportions, and optional chrome take priority over topic-based presets. Omitting chrome flags never adds a brand, date, or page number.',
  properties: {
    background: COLOR,
    foreground: COLOR,
    accent: COLOR,
    secondary: COLOR,
    muted: COLOR,
    heading_font: FONT,
    body_font: FONT,
    east_asian_font: FONT,
    heading_font_size: FONT_SIZE,
    body_font_size: FONT_SIZE,
    aspect_ratio: { type: 'string', enum: ['16:9', '4:3', '16:10', '1:1', '9:16'] },
    width: { type: 'number', minimum: 4, maximum: PPTX_LIMITS.maxDimension },
    height: { type: 'number', minimum: 4, maximum: PPTX_LIMITS.maxDimension },
    show_page_numbers: { type: 'boolean' },
    show_brand: { type: 'boolean' },
    show_date: { type: 'boolean' },
  },
})

// New authoring never selects a preset or an automatically positioned footer.
// Keep the legacy design contract above for reading and rendering older files.
export const PPTX_AUTHORING_DESIGN_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  description: 'Canvas colors, typography, and optional inch dimensions (supply width+height together).',
  properties: Object.freeze(Object.fromEntries([
    'background', 'foreground', 'accent', 'secondary', 'muted',
    'heading_font', 'body_font', 'east_asian_font', 'heading_font_size', 'body_font_size',
    'aspect_ratio', 'width', 'height',
  ].map((name) => [name, PPTX_DESIGN_SCHEMA.properties[name]]))),
})

export const PPTX_CHART_TYPES = Object.freeze([
  'bar', 'bar-stacked', 'bar-horizontal', 'line', 'area', 'pie', 'doughnut',
])

export const PPTX_CHART_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  description: 'Editable chart; each series length must match categories.',
  properties: {
    type: { type: 'string', enum: PPTX_CHART_TYPES },
    categories: { type: 'array', maxItems: PPTX_LIMITS.points, items: LABEL },
    series: {
      type: 'array', minItems: 1, maxItems: PPTX_LIMITS.series,
      items: {
        type: 'object', additionalProperties: false,
        properties: {
          name: LABEL,
          values: { type: 'array', minItems: 1, maxItems: PPTX_LIMITS.points, items: { type: 'number' } },
        },
        required: ['values'],
      },
    },
    colors: { type: 'array', minItems: 1, maxItems: PPTX_LIMITS.points, items: COLOR },
    show_legend: { type: 'boolean' },
    show_values: { type: 'boolean' },
    legend_position: { type: 'string', enum: ['b', 't', 'l', 'r'] },
    x_axis_title: LABEL,
    y_axis_title: LABEL,
    number_format: { type: 'string', maxLength: 80 },
  },
  required: ['type', 'series'],
})

export const PPTX_TABLE_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  description: 'Editable rectangular table.',
  properties: {
    rows: {
      type: 'array', minItems: 1, maxItems: PPTX_LIMITS.rows,
      items: {
        type: 'array', minItems: 1, maxItems: PPTX_LIMITS.columns,
        items: { anyOf: [{ type: 'string', maxLength: 2000 }, { type: 'number' }, { type: 'boolean' }, { type: 'null' }] },
      },
    },
    header: { type: 'boolean' },
    column_widths: {
      type: 'array', minItems: 1, maxItems: PPTX_LIMITS.columns,
      items: EXTENT,
    },
    // Models reliably put a table's colours on the table they describe. Accepting
    // them here costs nothing, while rejecting them threw away a whole generated
    // deck to move three colour fields one level up. The element's own values win.
    header_fill: COLOR,
    header_color: COLOR,
    line_color: COLOR,
  },
  required: ['rows'],
})

const FRAME = Object.freeze({ x: FRACTION, y: FRACTION, w: EXTENT, h: EXTENT })
const TEXT_STYLE = Object.freeze({
  font_size: FONT_SIZE,
  font_face: FONT,
  color: COLOR,
  bold: { type: 'boolean' },
  italic: { type: 'boolean' },
  align: { type: 'string', enum: ['left', 'center', 'right'] },
  valign: { type: 'string', enum: ['top', 'mid', 'bottom'] },
})

function elementSchema(type, properties, required = []) {
  return {
    type: 'object',
    additionalProperties: false,
    properties: { type: { type: 'string', const: type }, ...FRAME, ...properties },
    required: ['type', 'x', 'y', 'w', 'h', ...required],
  }
}

export const PPTX_ELEMENT_SCHEMA = Object.freeze({
  description: 'Native element in draw order; x/y/w/h are slide fractions (x+w<=1, y+h<=1).',
  oneOf: [
    elementSchema('text', {
      text: TEXT,
      role: { type: 'string', enum: ['heading', 'body', 'caption'] },
      ...TEXT_STYLE,
      fill: COLOR,
    }, ['text']),
    elementSchema('shape', {
      shape: { type: 'string', enum: ['rect', 'roundRect', 'ellipse', 'triangle', 'chevron'] },
      fill: COLOR,
      line_color: COLOR,
      line_width: { type: 'number', minimum: 0, maximum: 10 },
      transparency: { type: 'number', minimum: 0, maximum: 100 },
    }, ['shape']),
    elementSchema('line', {
      w: FRACTION,
      h: FRACTION,
      line_color: COLOR,
      line_width: { type: 'number', minimum: 0, maximum: 10 },
      begin_arrow: { type: 'string', enum: ['none', 'triangle'] },
      end_arrow: { type: 'string', enum: ['none', 'triangle'] },
      flip_vertical: { type: 'boolean' },
    }),
    elementSchema('chart', { chart: PPTX_CHART_SCHEMA, font_face: FONT, font_size: FONT_SIZE }, ['chart']),
    elementSchema('table', {
      table: PPTX_TABLE_SCHEMA,
      ...TEXT_STYLE,
      fill: COLOR,
      header_fill: COLOR,
      header_color: COLOR,
      line_color: COLOR,
    }, ['table']),
    elementSchema('image', {
      image_index: {
        type: 'integer', minimum: 1, maximum: PPTX_LIMITS.imageIndex,
        description: '1-based index into images[].',
      },
      fit: { type: 'string', enum: ['contain', 'cover', 'stretch'] },
      alt: LABEL,
    }, ['image_index']),
  ],
})

export const PPTX_SLIDE_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  description: 'A requested slide, with no implicit cover or closing page. Prefer elements for user-directed compositions. Legacy layout/content fields remain supported; elements automatically select canvas and must not be mixed with legacy content fields.',
  properties: {
    title: TEXT,
    layout: { type: 'string', enum: ['canvas', 'cover', 'section', 'kpi', 'chart', 'table', 'statement', 'split', 'process', 'quote', 'bullets', 'end'] },
    background: COLOR,
    notes: TEXT,
    elements: { type: 'array', minItems: 1, maxItems: PPTX_LIMITS.elements, items: PPTX_ELEMENT_SCHEMA },
    eyebrow: LABEL,
    bullets: { type: 'array', maxItems: PPTX_LIMITS.bullets, items: TEXT },
    body: TEXT,
    subtitle: TEXT,
    kpi: {
      type: 'array', maxItems: 4,
      items: {
        type: 'object', additionalProperties: false,
        properties: { value: LABEL, label: LABEL, unit: LABEL, delta: LABEL },
        required: ['value'],
      },
    },
    chart: PPTX_CHART_SCHEMA,
    table: PPTX_TABLE_SCHEMA,
    quote: {
      oneOf: [TEXT, {
        type: 'object', additionalProperties: false,
        properties: { text: TEXT, source: LABEL },
        required: ['text'],
      }],
    },
  },
  required: ['title'],
})

/** Model-facing authoring is separate from historical Markdown/source slots. */
export const PPTX_AUTHORING_SLIDE_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  description: 'Slide canvas composed solely of elements[].',
  properties: {
    title: { ...TEXT, description: 'Metadata only (not rendered).' },
    background: COLOR,
    notes: TEXT,
    elements: PPTX_SLIDE_SCHEMA.properties.elements,
  },
  required: ['elements'],
})

export const PPTX_REPAIR_PARAMETERS = Object.freeze({
  type: 'object', additionalProperties: false,
  properties: {
    repair_from_tool_call_id: { type: 'string', minLength: 1, maxLength: 200, description: 'Same-turn failed create_pptx tool_call_id.' },
    base_digest: { type: 'string', pattern: '^[a-f0-9]{64}$', description: 'Exact base_digest from pptx_preflight.' },
    edits: {
      type: 'array', minItems: 1, maxItems: PPTX_LIMITS.elements,
      description: 'Geometry-only patches (x/y/w/h) on existing elements.',
      items: {
        type: 'object', additionalProperties: false,
        properties: {
          slide_index: { type: 'integer', minimum: 0, maximum: PPTX_LIMITS.slides - 1 },
          element_index: { type: 'integer', minimum: 0, maximum: PPTX_LIMITS.elements - 1 },
          set: {
            type: 'object', additionalProperties: false,
            properties: { x: FRACTION, y: FRACTION, w: FRACTION, h: FRACTION },
            anyOf: ['x', 'y', 'w', 'h'].map((name) => ({ required: [name] })),
          },
        },
        required: ['slide_index', 'element_index', 'set'],
      },
    },
  },
  required: ['repair_from_tool_call_id', 'base_digest', 'edits'],
})
