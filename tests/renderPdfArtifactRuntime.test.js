import assert from 'node:assert/strict'
import { channel } from 'node:diagnostics_channel'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { PDFDocument, rgb } from 'pdf-lib'
import sharp from 'sharp'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gugo-render-pdf-runtime-'))
const workspace = path.join(root, 'workspace')
const artifactDirectory = path.join(root, 'artifacts')
process.env.APP_DATA_DIR = path.join(root, 'data')
process.env.ARTIFACT_DIR = artifactDirectory
process.env.WORKSPACE_ROOT = workspace
process.env.WORKSPACE_FS_ENABLED = '1'
process.env.WORKSPACE_SHARED_TRUSTED = '1'
fs.mkdirSync(workspace, { recursive: true })

const { dispatchPdfTool } = await import('../server/adapters/pdfTools.js')
const { executeGeneratedArtifactTool } = await import('../server/services/loop/heuristics/generatedArtifactExecutor.js')
const { createHostToolDispatch } = await import('../server/services/toolDispatchCapabilities.js')
const directToolDispatch = createHostToolDispatch({ dispatchPdfTool })
const { runToolsLoop, SERVER_TOOL_SPECS } = await import('../server/services/jobTools.js')
const { createUser, closeDb } = await import('../server/db.js')
const { setDefaultOutputDirectory } = await import('../server/services/localFileAccessService.js')
const { upsertSession } = await import('../server/services/sessionStore.js')
const { listTurnArtifacts } = await import('../server/services/turnArtifactStore.js')

test.after(() => {
  closeDb()
  fs.rmSync(root, { recursive: true, force: true })
})

test('runToolsLoop records and delivers every page returned by render_pdf_pages', async () => {
  const userId = 'render-pdf-runtime-user'
  const sessionId = 'render-pdf-runtime-session'
  const turnId = 'render-pdf-runtime-turn'
  createUser({ id: userId, email: 'render-pdf-runtime@example.com' })
  upsertSession({ id: sessionId, userId, title: 'PDF render runtime' })
  setDefaultOutputDirectory({ userId, rootPath: path.join(root, 'normal-output') })

  const source = await PDFDocument.create()
  source.addPage([120, 80]).drawRectangle({ x: 0, y: 0, width: 120, height: 80, color: rgb(1, 0, 0) })
  source.addPage([140, 90]).drawRectangle({ x: 0, y: 0, width: 140, height: 90, color: rgb(0, 0, 1) })
  fs.writeFileSync(path.join(workspace, 'two-pages.pdf'), await source.save())

  let modelCalls = 0
  const result = await runToolsLoop({
    job: {
      id: turnId,
      userId,
      sessionId,
      origin: 'chat',
      prompt: '把 two-pages.pdf 转成图片，每一页都要交付',
      userPrompt: '把 two-pages.pdf 转成图片，每一页都要交付',
    },
    step: { id: turnId, kind: 'chat' },
    messages: [{ role: 'user', content: '把 two-pages.pdf 转成图片，每一页都要交付' }],
    intentMode: 'execute',
    toolSpecs: SERVER_TOOL_SPECS,
    enableToolHooks: false,
    requestToolApproval: async ({ args }) => ({ proceed: true, args }),
    runModel: async ({ messages, tools, toolChoice }) => {
      modelCalls += 1
      const names = tools.map((spec) => spec?.function?.name)
      assert.equal(names.includes('generate_image'), false)
      assert.equal(names.includes('render_pdf_pages'), true)
      assert.equal(names.includes('set_deliverables'), true)
      if (modelCalls === 1) {
        return {
          content: '',
          toolCalls: [{
            id: 'render-real-pages',
            type: 'function',
            function: {
              name: 'render_pdf_pages',
              arguments: JSON.stringify({ input: 'two-pages.pdf', dpi: 72, format: 'png' }),
            },
          }],
        }
      }
      const renderedMessage = messages.findLast((message) => message?.role === 'tool'
        && message?.name === 'render_pdf_pages')
      const rendered = JSON.parse(renderedMessage.content)
      assert.equal(rendered.artifactIds.length, 2)
      if (modelCalls === 2) {
        assert.deepEqual(toolChoice, {
          type: 'function',
          function: { name: 'set_deliverables' },
        })
        return {
          content: '',
          toolCalls: [{
            id: 'select-real-pages',
            type: 'function',
            function: {
              name: 'set_deliverables',
              arguments: JSON.stringify({ artifact_ids: rendered.artifactIds }),
            },
          }],
        }
      }
      return { content: '两页 PDF 已分别转换并交付。', toolCalls: [] }
    },
  })

  assert.equal(modelCalls, 3)
  assert.equal(result.artifactIds.length, 2)
  assert.deepEqual(result.deliveryArtifactIds, result.artifactIds)
  const artifacts = listTurnArtifacts({ userId, sessionId, turnId })
  assert.equal(artifacts.length, 2)
  for (const [index, artifact] of artifacts.entries()) {
    const bytes = fs.readFileSync(path.join(artifactDirectory, artifact.filename))
    assert.deepEqual(bytes.subarray(0, 8), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
    const metadata = await sharp(bytes).metadata()
    assert.deepEqual([metadata.width, metadata.height], index === 0 ? [120, 80] : [140, 90])
  }
})

test('render_pdf_pages rolls back a later invalid page and retries without duplicate files', async () => {
  const userId = 'render-pdf-transaction-user'
  const sessionId = 'render-pdf-transaction-session'
  const turnId = 'render-pdf-transaction-turn'
  const outputDirectory = path.join(root, 'transaction-output')
  createUser({ id: userId, email: 'render-pdf-transaction@example.com' })
  upsertSession({ id: sessionId, userId, title: 'PDF transactional render' })
  setDefaultOutputDirectory({ userId, rootPath: outputDirectory })

  const source = await PDFDocument.create()
  source.addPage([120, 80]).drawRectangle({ x: 0, y: 0, width: 120, height: 80, color: rgb(1, 0, 0) })
  source.addPage([140, 90]).drawRectangle({ x: 0, y: 0, width: 140, height: 90, color: rgb(0, 0, 1) })
  fs.writeFileSync(path.join(workspace, 'two-pages-transaction.pdf'), await source.save())

  let imageWrites = 0
  let retryObserved = false
  const managedPngDescriptors = new Map()
  const originalOpenSync = fs.openSync
  const originalCloseSync = fs.closeSync
  const originalWriteFileSync = fs.writeFileSync
  fs.openSync = (target, flags, mode) => {
    const descriptor = originalOpenSync(target, flags, mode)
    const filename = String(target)
    const isManagedPngStaging = path.dirname(filename) === artifactDirectory
      && path.extname(filename).toLowerCase() === '.tmp'
      && path.basename(filename).toLowerCase().includes('.png.')
    managedPngDescriptors.set(descriptor, isManagedPngStaging)
    return descriptor
  }
  fs.closeSync = (descriptor) => {
    try {
      return originalCloseSync(descriptor)
    } finally {
      managedPngDescriptors.delete(descriptor)
    }
  }
  fs.writeFileSync = (target, content, options) => {
    const filename = String(target)
    const isManagedPng = typeof target === 'number'
      ? managedPngDescriptors.get(target) === true
      : path.dirname(filename) === artifactDirectory
        && path.extname(filename).toLowerCase() === '.png'
    if (isManagedPng) {
      imageWrites += 1
      if (imageWrites === 2) {
        return originalWriteFileSync(target, Buffer.from('invalid second page'), options)
      }
      if (imageWrites === 3) {
        retryObserved = true
        assert.equal(listTurnArtifacts({ userId, sessionId, turnId }).length, 0)
        assert.deepEqual(fs.readdirSync(outputDirectory), [])
      }
    }
    return originalWriteFileSync(target, content, options)
  }

  let modelCalls = 0
  try {
    const result = await runToolsLoop({
      job: {
        id: turnId,
        userId,
        sessionId,
        origin: 'chat',
        prompt: '把 two-pages-transaction.pdf 转成图片，每一页都保存到默认目录',
        userPrompt: '把 two-pages-transaction.pdf 转成图片，每一页都保存到默认目录',
      },
      step: { id: turnId, kind: 'chat' },
      messages: [{ role: 'user', content: '把 two-pages-transaction.pdf 转成图片，每一页都保存到默认目录' }],
      intentMode: 'execute',
      toolSpecs: SERVER_TOOL_SPECS,
      enableToolHooks: false,
      requestToolApproval: async ({ args }) => ({ proceed: true, args }),
      runModel: async ({ messages }) => {
        modelCalls += 1
        if (modelCalls === 1 || modelCalls === 2) {
          if (modelCalls === 2) {
            const failedMessage = messages.findLast((message) => message?.role === 'tool'
              && message?.name === 'render_pdf_pages')
            const failed = JSON.parse(failedMessage.content)
            assert.equal(failed.ok, false)
            assert.equal(failed.retryable, true)
            assert.equal(failed.artifactId, undefined)
            assert.equal(failed.artifactIds, undefined)
            assert.equal(listTurnArtifacts({ userId, sessionId, turnId }).length, 0)
            assert.deepEqual(fs.readdirSync(outputDirectory), [])
          }
          return {
            content: '',
            toolCalls: [{
              id: `render-transaction-pages-${modelCalls}`,
              type: 'function',
              function: {
                name: 'render_pdf_pages',
                arguments: JSON.stringify({ input: 'two-pages-transaction.pdf', dpi: 72, format: 'png' }),
              },
            }],
          }
        }
        const renderedMessage = messages.findLast((message) => message?.role === 'tool'
          && message?.name === 'render_pdf_pages')
        const rendered = JSON.parse(renderedMessage.content)
        assert.equal(rendered.ok, true)
        assert.equal(rendered.artifactIds.length, 2)
        if (modelCalls === 3) {
          return {
            content: '',
            toolCalls: [{
              id: 'select-transaction-pages',
              type: 'function',
              function: {
                name: 'set_deliverables',
                arguments: JSON.stringify({ artifact_ids: rendered.artifactIds }),
              },
            }],
          }
        }
        return { content: '两页 PDF 已分别转换并交付。', toolCalls: [] }
      },
    })

    assert.equal(result.artifactIds.length, 2)
  } finally {
    fs.openSync = originalOpenSync
    fs.closeSync = originalCloseSync
    fs.writeFileSync = originalWriteFileSync
  }

  assert.equal(retryObserved, true)
  assert.equal(imageWrites, 4)
  assert.equal(modelCalls, 4)
  const artifacts = listTurnArtifacts({ userId, sessionId, turnId })
  assert.equal(artifacts.length, 2)
  assert.deepEqual(
    fs.readdirSync(outputDirectory).sort(),
    ['two-pages-transaction-page-1.png', 'two-pages-transaction-page-2.png'],
  )
  assert.deepEqual(
    fs.readdirSync(artifactDirectory)
      .filter((filename) => filename.startsWith('two-pages-transaction-page-') && filename.endsWith('.png'))
      .sort(),
    ['two-pages-transaction-page-1.png', 'two-pages-transaction-page-2.png'],
  )
})

function renderJob(id) {
  const userId = 'render-' + id
  const sessionId = userId + '-session'
  const turnId = userId + '-turn'
  createUser({ id: userId, email: userId + '@example.com' })
  upsertSession({ id: sessionId, userId, title: 'Streaming PDF render' })
  const output = path.join(root, id)
  setDefaultOutputDirectory({ userId, rootPath: output })
  return {
    userId, sessionId, turnId, output,
    render: (args, signal) => executeGeneratedArtifactTool({
      name: 'render_pdf_pages', args: { dpi: 72, ...args }, signal,
      job: { userId, sessionId, id: turnId, origin: 'chat' },
      step: { id: turnId, kind: 'chat' }, requiresLocalArtifactDelivery: true,
      toolDispatch: directToolDispatch,
    }),
  }
}

test('the page consumer receives ordered buffers while the render result retains only metadata', async () => {
  const source = await PDFDocument.create()
  source.addPage([48, 24])
  source.addPage([64, 32])
  fs.writeFileSync(path.join(workspace, 'consume.pdf'), await source.save())
  const args = { input: 'consume.pdf', pages: [2, 1], dpi: 72 }
  const received = []
  const rendered = await dispatchPdfTool('render_pdf_pages', args, {
    onRenderPage(page, buffer, info) {
      assert.equal(info.renderedPageCount, 2)
      assert.equal(buffer.length, page.size)
      assert.equal(Buffer.isBuffer(buffer), true)
      received.push(page.page)
    },
  })
  assert.deepEqual(received, [2, 1])
  assert.deepEqual(rendered.pages.map(page => page.width), [64, 48])
  assert.ok(rendered.pages.every(page => !('buffer' in page)))
  const failure = new Error('page write failed')
  await assert.rejects(dispatchPdfTool('render_pdf_pages', args, {
    onRenderPage() { throw failure },
  }), error => error === failure)
})

test('batch delivery keeps the first selected page for vision and writes every ordered page', async () => {
  const job = renderJob('ordered-pages')
  const source = await PDFDocument.create()
  for (const width of [72, 96, 120]) source.addPage([width, 36])
  fs.writeFileSync(path.join(workspace, 'ordered.pdf'), await source.save())
  const result = await job.render({ input: 'ordered.pdf', pages: [3, 1, 2], title: 'ordered' })
  assert.equal(result.ok, true)
  assert.deepEqual(result.pages.map(page => page.page), [3, 1, 2])
  assert.equal(listTurnArtifacts(job).length, 3)
  const first = fs.readFileSync(path.join(job.output, 'ordered-page-3.png'))
  assert.equal(result.image.data, first.toString('base64'))
  for (const page of result.pages) {
    assert.equal(page.deliveryStatus, 'delivered')
    assert.equal('buffer' in page, false)
    const delivered = fs.readFileSync(path.join(job.output, page.filename))
    assert.deepEqual(delivered, fs.readFileSync(path.join(artifactDirectory, page.filename)))
    assert.equal((await sharp(delivered).metadata()).width, page.width)
  }
})

test('a later render failure removes the already staged first page before any publication', async t => {
  const job = renderJob('late-failure')
  const source = await PDFDocument.create()
  source.addPage([96, 48])
  source.addPage([8000, 8000])
  fs.writeFileSync(path.join(workspace, 'oversized.pdf'), await source.save())
  const staged = path.join(artifactDirectory, 'oversized-page-1.png')
  let stagedBeforeClose = false
  const launches = channel('child_process')
  const observe = ({ process: child }) => {
    child.once('close', () => { stagedBeforeClose = fs.existsSync(staged) })
  }
  launches.subscribe(observe)
  t.after(() => launches.unsubscribe(observe))
  await assert.rejects(job.render({ input: 'oversized.pdf' }), { code: 'PDF_RENDER_PIXEL_LIMIT_EXCEEDED' })
  assert.equal(stagedBeforeClose, true)
  assert.equal(fs.existsSync(staged), false)
  assert.deepEqual(listTurnArtifacts(job), [])
  assert.deepEqual(fs.readdirSync(job.output), [])
})

test('cancelling after the first staged page leaves no managed or delivered page', async t => {
  const job = renderJob('cancel-pages')
  const source = await PDFDocument.create()
  source.addPage([72, 36])
  source.addPage([96, 48])
  fs.writeFileSync(path.join(workspace, 'cancel-pages.pdf'), await source.save())
  const controller = new AbortController()
  const launches = channel('child_process')
  const observe = ({ process: child }) => {
    // Register after the host receiver so cancellation follows its first synchronous write.
    child.once('spawn', () => child.once('message', () => {
      if (fs.existsSync(path.join(artifactDirectory, 'cancel-pages-page-1.png'))) controller.abort()
    }))
  }
  launches.subscribe(observe)
  t.after(() => launches.unsubscribe(observe))
  await assert.rejects(job.render({ input: 'cancel-pages.pdf' }, controller.signal), {
    name: 'AbortError', code: 'ABORT_ERR',
  })
  assert.deepEqual(fs.readdirSync(artifactDirectory).filter(name => name.startsWith('cancel-pages-')), [])
  assert.deepEqual(listTurnArtifacts(job), [])
  assert.deepEqual(fs.readdirSync(job.output), [])
})

test('replacement rejects a multi-page selection before staging and a single selection keeps its title', async () => {
  const job = renderJob('selected-page')
  const source = await PDFDocument.create()
  source.addPage([72, 36])
  source.addPage([96, 48])
  fs.writeFileSync(path.join(workspace, 'selected-page.pdf'), await source.save())
  const args = { input: 'selected-page.pdf', title: 'picked' }
  await assert.rejects(job.render({ ...args, replace_artifact_id: 'existing' }), {
    code: 'artifact_replacement_requires_single_page',
  })
  assert.deepEqual(fs.readdirSync(artifactDirectory).filter(name => name.startsWith('picked')), [])
  const result = await job.render({ ...args, pages: [2] })
  assert.deepEqual(fs.readdirSync(job.output), ['picked.png'])
  assert.equal(result.pages[0].page, 2)
  assert.equal(result.image.data, fs.readFileSync(path.join(job.output, 'picked.png')).toString('base64'))
})
