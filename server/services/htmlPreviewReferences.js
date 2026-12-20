import { Parser } from 'parse5'
import { srcsetReferences } from './localHtmlReferenceSyntax.js'

const LOCAL_ATTRIBUTES = [
  ['audio', 'src', 'media'],
  ['embed', 'src', 'resource'],
  ['iframe', 'src', 'html'],
  ['img', 'src', 'image'],
  ['input', 'src', 'image'],
  ['object', 'data', 'resource'],
  ['script', 'src', 'script'],
  ['source', 'src', 'resource'],
  ['track', 'src', 'resource'],
  ['video', 'src', 'media'],
  ['video', 'poster', 'image'],
  ['image', 'href', 'image'],
  ['image', 'xlink:href', 'image'],
  ['use', 'href', 'resource'],
  ['use', 'xlink:href', 'resource'],
]

const RESOURCE_TAGS = new Set([...LOCAL_ATTRIBUTES.map(([tag]) => tag), 'link', 'style'])

function parseDocument(source) {
  // Match JSDOM's inert parsing, including markup inside noscript.
  const parser = new Parser({ scriptingEnabled: false })
  const { tokenizer } = parser
  const step = Math.max(64 * 1024, Math.ceil(source.length / 64))
  let offset = 0
  while (offset + step < source.length) {
    tokenizer.write(source.slice(offset, offset + step), false)
    offset += step
    // parse5 builds long tokens one code point at a time. On Node/V8 a UTF-8
    // byte count flattens the concatenation chain without changing any token.
    // Bound repeated scans to 64 chunks even for a single large data URL.
    for (const value of [tokenizer.currentCharacterToken?.chars, tokenizer.currentAttr?.value, tokenizer.currentToken?.data]) {
      if (value?.length >= step / 2) Buffer.byteLength(value, 'utf8')
    }
  }
  tokenizer.write(source.slice(offset), true)
  return parser.document
}

// Walk the repaired HTML tree in document order. Template contents have their
// own document fragment and are outside document queries.
function* descendants(root) {
  const stack = [root.childNodes.values()]
  while (stack.length) {
    const { value: node, done } = stack.at(-1).next()
    if (done) {
      stack.pop()
      continue
    }
    yield node
    if (node.childNodes?.length) stack.push(node.childNodes.values())
  }
}

function textContent(element) {
  let text = ''
  for (const node of descendants(element)) {
    if (node.nodeName === '#text') text += node.value
  }
  return text
}

function hasAncestor(node, tag) {
  for (let parent = node.parentNode; parent; parent = parent.parentNode) {
    if (parent.tagName === tag) return true
  }
  return false
}

export function parsePreviewReferences(source) {
  const document = parseDocument(String(source || ''))
  const byTag = new Map()
  const styles = []
  const srcsets = []
  for (const node of descendants(document)) {
    const tag = node.tagName
    if (!tag) continue
    const relevant = RESOURCE_TAGS.has(tag)
    if (!relevant && !node.attrs.length) continue
    const attrs = Object.create(null)
    for (const { name, prefix, value } of node.attrs) {
      attrs[prefix ? prefix + ':' + name : name] = value
    }
    if (attrs.style !== undefined) styles.push(attrs.style)
    if (!relevant) continue
    if (!byTag.has(tag)) byTag.set(tag, [])
    byTag.get(tag).push({ node, attrs })
    if ((tag === 'img' || tag === 'source') && attrs.srcset !== undefined) {
      srcsets.push({ node, value: attrs.srcset })
    }
  }
  return { elements: (tag) => byTag.get(tag) || [], styles, srcsets, textContent }
}

export function localPreviewReferences(document, cssReferences, scriptReferences, executableTypes) {
  const references = []
  for (const [tag, attribute, kind] of LOCAL_ATTRIBUTES) {
    for (const { node, attrs } of document.elements(tag)) {
      if (tag === 'input' && attrs.type?.toLowerCase() !== 'image') continue
      if ((tag === 'image' || tag === 'use') && !hasAncestor(node, 'svg')) continue
      const value = attrs[attribute]
      if (value) references.push({ value, kind })
    }
  }
  for (const { node, value } of document.srcsets) {
    const kind = hasAncestor(node, 'picture') ? 'image' : 'resource'
    for (const url of srcsetReferences(value)) references.push({ value: url, kind })
  }
  for (const { attrs } of document.elements('link')) {
    if (attrs.href === undefined) continue
    const rel = String(attrs.rel || '').toLowerCase().split(/\s+/)
    const kind = rel.includes('stylesheet') ? 'style'
      : rel.some((value) => ['icon', 'apple-touch-icon', 'mask-icon'].includes(value)) ? 'image'
        : rel.some((value) => ['preload', 'modulepreload', 'manifest'].includes(value)) ? 'resource'
          : null
    if (kind) references.push({ value: attrs.href, kind })
  }
  for (const style of document.styles) references.push(...cssReferences(style))
  for (const { node } of document.elements('style')) references.push(...cssReferences(textContent(node)))
  for (const { node, attrs } of document.elements('script')) {
    if (attrs.src !== undefined) continue
    const type = String(attrs.type || '').trim().toLowerCase().split(';', 1)[0].trim()
    if (!executableTypes || !type || executableTypes.has(type)) references.push(...scriptReferences(textContent(node)))
  }
  return references
}
