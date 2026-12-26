import { createContext, memo, useContext, useState } from 'react'
import ReactMarkdown, { defaultUrlTransform } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import rehypeSanitize, { defaultSchema } from 'rehype-sanitize'
import rehypeHighlight from 'rehype-highlight'
import FullscreenMediaModal from './FullscreenMediaModal.jsx'
import { findArtifactReferenceByHref, findArtifactReferenceByLocalPath, normalizeArtifactLocalPath, remarkArtifactReferences, remarkLocalPathLinks } from '../lib/artifactReferences.js'
import { findArtifactReferenceBySupersededArtifactHref } from '../lib/artifactReferencePath.js'
import { OutputTable } from './markdown/OutputReader.jsx'
import { CodeBlock, SelectableFileLink } from './markdown/MarkdownControls.jsx'
import { nodeText } from './markdown/markdownUtils.js'
import { MarkdownImageProvider, MarkdownImageRenderer } from './markdown/MarkdownImage.jsx'
import remarkInlineWebLinks from './markdown/remarkInlineWebLinks.js'

/**
 * MarkdownRenderer —— 安全渲染 Markdown + 代码高亮
 *
 * 流程：
 * 1. ReactMarkdown 把 markdown 解析为 hast
 * 2. rehype-sanitize 清洗危险 HTML（XSS 防护，schema 见 sanitizeSchema）
 * 3. rehype-highlight 给代码块加语法高亮 className
 *
 * highlight.js 只负责生成 token class，主题色由 index.css 的语义变量提供。
 */

const sanitizeSchema = {
  ...defaultSchema,
  attributes: {
    ...defaultSchema.attributes,
    code: [...(defaultSchema.attributes?.code || []), 'className'],
    pre: [...(defaultSchema.attributes?.pre || []), 'className'],
    span: [...(defaultSchema.attributes?.span || []), 'className'],
    a: [...(defaultSchema.attributes?.a || []), 'target', 'rel'],
  },
  // ★ 允许 file:// 协议,供「裸绝对路径 → 可点击链接」使用。
  // 点击永远被 onLinkClick 拦截,浏览器不会真的导航到 file://。
  protocols: {
    ...(defaultSchema.protocols || {}),
    href: [...new Set([...(defaultSchema.protocols?.href || []), 'file'])],
  },
}

function isLocalPathHref(href = '') {
  const value = String(href || '')
  return /^file:\/\//i.test(value) || Boolean(normalizeArtifactLocalPath(value))
}

function markdownUrlTransform(value) {
  // Local paths are rendered without an href below and every click is
  // intercepted by the registered-reference resolver. All other protocols
  // retain react-markdown's default URL safety policy.
  return isLocalPathHref(value) ? value : defaultUrlTransform(value)
}

function isProtectedArtifactHref(href = '') {
  try {
    return /^\/api\/(?:artifacts|local-files)\//.test(new URL(String(href || ''), 'http://artifact.local').pathname)
  } catch {
    return /^\/api\/(?:artifacts|local-files)\//.test(String(href || ''))
  }
}

function referenceLocalPath(reference) {
  const candidates = [
    reference?.path,
    reference?.fullPath,
    reference?.outputPath,
    reference?.localPath,
  ]
  return candidates.find((value) => normalizeArtifactLocalPath(value)) || ''
}

const StreamingMarkdownContext = createContext(false)
const CodeBlockContext = createContext(false)
const streamingRehypePlugins = [[rehypeSanitize, sanitizeSchema]]
const finishedRehypePlugins = [...streamingRehypePlugins, rehypeHighlight]

// Use stable renderer types even when the per-message link handler or stream
// state changes. React can keep the code block DOM and its scroll position.
function MarkdownPre({ children }) {
  const streaming = useContext(StreamingMarkdownContext)
  return <CodeBlockContext.Provider value><CodeBlock streaming={streaming}>{children}</CodeBlock></CodeBlockContext.Provider>
}

function MarkdownCode({ className, children, ...props }) {
  const block = useContext(CodeBlockContext)
  if (block || className) return <code className={className} {...props}>{children}</code>
  return (
    <code className="rounded-control border border-ink/10 bg-paper-2 px-1.5 py-0.5 text-[0.86em] font-medium text-ink-soft" {...props}>
      {children}
    </code>
  )
}

function MarkdownTable({ children, ...props }) {
  return (
    <OutputTable streaming={useContext(StreamingMarkdownContext)}>
      <table className="m-0 w-full border-collapse text-sm [&_tbody_tr:hover]:bg-paper-2/40 [&_tbody_tr:last-child_td]:border-b-0" {...props}>{children}</table>
    </OutputTable>
  )
}

function MarkdownHeaderCell({ children, ...props }) {
  return <th className="whitespace-nowrap border-b border-ink/12 bg-paper-2/75 px-3 py-2 text-left text-xs font-semibold text-ink-soft" {...props}>{children}</th>
}

function MarkdownCell({ children, ...props }) {
  const text = nodeText(children).trim()
  const compact = text.length <= 12 && !text.includes('\n')
  return <td className={`border-b border-ink/[0.08] px-3 py-2 align-top ${compact ? 'whitespace-nowrap' : ''}`} {...props}>{children}</td>
}

function WorkspaceImagePlaceholder({ alt }) {
  return <span className="inline-block rounded-control border border-ink-fade/30 px-2 py-1 text-ink-fade" data-testid="workspace-markdown-image-blocked">{alt || '□'}</span>
}

function MarkdownRenderer({ artifactReferences = [], children, className = '', onLinkClick, streaming = false, allowImages = true }) {
  const [fullscreen, setFullscreen] = useState(null)

  return (
    <div className={`chat-markdown prose prose-sm max-w-none leading-[1.75] ${streaming ? 'chat-markdown-streaming' : ''} ${className}`}>
      <MarkdownImageProvider loadRemote={!streaming} onOpen={setFullscreen}>
      <StreamingMarkdownContext.Provider value={streaming}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, [remarkArtifactReferences, { references: artifactReferences }], remarkLocalPathLinks, remarkInlineWebLinks]}
        urlTransform={markdownUrlTransform}
        rehypePlugins={streaming ? streamingRehypePlugins : finishedRehypePlugins}
        components={{
          // 自定义链接：本地路径可点击打开;普通链接新标签页打开 + noopener
          a: ({ href, children, ...props }) => {
            const isLocalPath = isLocalPathHref(href)
            const artifactReference = findArtifactReferenceByHref(artifactReferences, href)
              || (isLocalPath && findArtifactReferenceByLocalPath(artifactReferences, href))
              || findArtifactReferenceBySupersededArtifactHref(artifactReferences, href)
            const isArtifactReference = Boolean(artifactReference)
            const visibleLocalPath = nodeText(children).trim()
            const normalizedVisibleLocalPath = normalizeArtifactLocalPath(visibleLocalPath)
            const trustedLocalPath = referenceLocalPath(artifactReference)
            const anchorProps = { ...props }
            delete anchorProps.node
            if (!isArtifactReference && isProtectedArtifactHref(href)) {
              return <span {...anchorProps} data-testid="blocked-artifact-link">{children}</span>
            }
            if (isLocalPath && !isArtifactReference) {
              return (
                <span
                  {...anchorProps}
                  data-testid="unverified-local-path"
                  className="font-mono text-[0.88em] text-ink-soft"
                >
                  {children}
                </span>
              )
            }
            if (isArtifactReference
              && normalizedVisibleLocalPath
              && normalizeArtifactLocalPath(trustedLocalPath) !== normalizedVisibleLocalPath) {
              return (
                <span
                  {...anchorProps}
                  data-testid="unverified-local-path"
                  className="font-mono text-[0.88em] text-ink-soft"
                >
                  {children}
                </span>
              )
            }
            if (isArtifactReference) {
              return (
                <SelectableFileLink
                  anchorProps={anchorProps}
                  href={artifactReference?.url || href}
                  localPath={trustedLocalPath}
                  onLinkClick={onLinkClick}
                >
                  {children}
                </SelectableFileLink>
              )
            }
            return (
              <a
                {...anchorProps}
                href={isLocalPath ? undefined : href}
                {...(isLocalPath ? {} : { target: '_blank', rel: 'noopener noreferrer' })}
                data-testid={isLocalPath ? 'inline-local-path-link' : undefined}
                className={isLocalPath
                    ? 'inline-flex rounded-control border border-ink/10 bg-paper-2 px-1.5 py-0.5 font-medium text-[0.88em] text-ink-soft no-underline hover:border-accent/40 hover:text-accent-ink'
                    : `break-words decoration-current/45 underline-offset-4 hover:decoration-current ${anchorProps.className || ''}`}
                onClick={(event) => {
                  if (isLocalPath) event.preventDefault()
                  if (onLinkClick?.(href, event)) event.preventDefault()
                }}
              >
                {children}
              </a>
            )
          },
          pre: MarkdownPre,
          code: MarkdownCode,
          // 图片：点击进入全屏查看器
          img: allowImages ? MarkdownImageRenderer : WorkspaceImagePlaceholder,
          // 引用块
          blockquote: ({ children, ...props }) => (
            <blockquote className="my-3 rounded-r-control border-l-2 border-ink/15 bg-paper-2/60 py-2 pl-3.5 pr-3 text-ink-soft" {...props}>
              {children}
            </blockquote>
          ),
          // 表格
          table: MarkdownTable,
          th: MarkdownHeaderCell,
          td: MarkdownCell,
        }}
      >
        {children || ''}
      </ReactMarkdown>
      </StreamingMarkdownContext.Provider>
      </MarkdownImageProvider>
      {fullscreen && (
        <FullscreenMediaModal
          src={fullscreen.src}
          alt={fullscreen.alt}
          onClose={() => setFullscreen(null)}
        />
      )}
    </div>
  )
}

export default memo(MarkdownRenderer)
