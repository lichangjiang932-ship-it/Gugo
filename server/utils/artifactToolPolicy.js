// @ts-check
export const GENERATED_ARTIFACT_TYPE = Object.freeze({
  generate_image: 'image',
  render_pdf_pages: 'image',
  create_pptx: 'pptx',
  create_docx: 'docx',
  create_xlsx: 'xlsx',
  create_pdf: 'pdf',
  create_html_app: 'html',
})

export const COMMAND_EXECUTION_TOOL_NAMES = new Set(['bash_exec', 'run_command'])
export const COMMAND_OUTPUT_TOOL_NAMES = new Set([...COMMAND_EXECUTION_TOOL_NAMES, 'docker_exec'])
export const LOCAL_ARTIFACT_TOOL_NAMES = new Set([
  'write_file',
  ...COMMAND_OUTPUT_TOOL_NAMES,
  'image_transform',
  'media_transform',
  'pdf_transform',
  'archive_create',
  'file_download',
])
