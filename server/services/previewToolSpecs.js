// @ts-check
const definitions = [
  ['preview_start_server',
    'Start the development server this project declares in .gugo/launch.json and wait until it serves. Reuses the running server when it is already up.',
    { configName: { type: 'string', maxLength: 120 } },
    []],
  ['preview_stop_server',
    'Stop the project development server and its child processes.',
    {}, []],
  ['preview_screenshot',
    'Capture what the preview panel is showing, as an image you can look at.',
    {}, []],
  ['preview_inspect_dom',
    'Read the preview page: title, visible text, headings, buttons, inputs and links, with their boxes. Pass a selector to read one element instead.',
    { selector: { type: 'string', maxLength: 400 } },
    []],
  ['preview_get_console_logs',
    'Read the console messages the preview page produced since the last read, including errors and warnings.',
    {}, []],
  ['preview_click',
    'Click an element in the preview page by CSS selector.',
    { selector: { type: 'string', minLength: 1, maxLength: 400 } },
    ['selector']],
  ['preview_type',
    'Type into an input or textarea in the preview page by CSS selector.',
    { selector: { type: 'string', minLength: 1, maxLength: 400 }, text: { type: 'string', maxLength: 4_000 } },
    ['selector', 'text']],
  ['preview_navigate',
    'Open HTTP(S), an authorized project HTML path or file:// URL, or a generated /api/artifacts/... HTML URL in the desktop preview. Local HTML requires no launch.json. Addresses on this machine open directly; an address elsewhere on the internet opens only after the reader approves it once.',
    { url: { type: 'string', maxLength: 2_048 } },
    ['url']],
]

/**
 * The model-facing schemas.
 *
 * Static, like the other core loop tools: the preview belongs to the project the
 * conversation is already in, not to an integration that is switched on, so it
 * needs no separate visibility gate of its own.
 */
export const PREVIEW_TOOL_SPECS = definitions.map(([name, description, properties, required]) => ({
  type: 'function',
  function: { name, description, parameters: { type: 'object', properties, required } },
}))
