import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

process.env.APP_DATA_DIR = path.join(os.tmpdir(), 'yma-job-clarification-tests', `${process.pid}-${Date.now()}`)

const { JobRuntime, recoverInterruptedJobs } = await import('../server/services/jobRuntime.js')
const { issueTestSession } = await import('./helpers/testAuth.js')

const resolveTestModelBinding = () => ({
  providerId: null,
  modelName: 'job-clarification-test-model',
  configRevision: null,
  env: {
    MODEL_BASE_URL: 'http://127.0.0.1:11434/v1',
    MODEL_NAME: 'job-clarification-test-model',
  },
})

test('clarification suspends a job and a steering answer resumes the same job', async () => {
  const { userId } = issueTestSession()
  let executions = 0
  const runtime = new JobRuntime({
    modelBindingResolver: resolveTestModelBinding,
    planner: (prompt) => ({
      title: 'Clarification job',
      prompt,
      steps: [{ id: 'execute', title: 'Execute', kind: 'execute', status: 'queued' }],
    }),
    executeStep: async () => {
      executions += 1
      if (executions === 1) {
        return {
          ok: false,
          truncated: true,
          paused: true,
          clarification: {
            question: 'CSV 还是 PDF？',
            why: '需要确认交付格式',
            options: ['CSV', 'PDF'],
          },
          output: { text: '' },
        }
      }
      return { ok: true, output: { text: 'CSV delivered' } }
    },
  })

  // Keep this fixture text-only: file-delivery acceptance is covered by its
  // own tests and must not turn a clarification lifecycle test into a DOCX job.
  const created = await runtime.createJob('Prepare a concise summary', { userId })
  assert.equal(await runtime.runOneTick(), true)
  const waiting = runtime.getJob(created.id, { userId })
  assert.equal(waiting.status, 'waiting')
  assert.equal(waiting.steps[0].status, 'queued')
  assert.equal(waiting.events.at(-1).type, 'awaiting_user')
  assert.equal(waiting.events.at(-1).payload.clarification.question, 'CSV 还是 PDF？')

  // Suspended work remains durable but is not runnable until the user answers.
  assert.equal(await runtime.runOneTick(), false)
  assert.equal(executions, 1)
  assert.deepEqual(recoverInterruptedJobs([{ id: created.id, status: 'waiting' }]), [])

  const response = runtime.steerJob(created.id, { userId, content: 'CSV' })
  assert.equal(response.accepted, true)
  assert.equal(response.job.status, 'queued')
  await runtime.drain()
  const completed = runtime.getJob(created.id, { userId })
  assert.equal(completed.status, 'completed')
  assert.equal(completed.steps[0].output.text, 'CSV delivered')
  assert.deepEqual(completed.steps.map((step) => step.kind), ['execute', 'verify', 'finalize'])
  assert.ok(completed.steps.every((step) => step.status === 'completed'))
})

test('matched-context-clarify-resume: consume the currency answer once and preserve the original report scope', async t => {
  const { userId } = issueTestSession()
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'matched-clarify-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const source = path.join(root, 'orders.json')
  const report = path.join(root, 'report.md')
  const input = JSON.stringify([{ id: 'A', cents: 2820 }, { id: 'B', cents: -120 }])
  fs.writeFileSync(source, input)
  const prompt = 'Summarize both order adjustments as one total. Ask for the missing currency first.'
  const answer = 'EUR. Put the total in bold.'
  const executions = []
  const runtime = new JobRuntime({
    modelBindingResolver: resolveTestModelBinding,
    planner: prompt => ({
      title: 'Order adjustments', prompt,
      steps: [{ id: 'total', title: 'Total adjustments', kind: 'execute', status: 'queued' }],
    }),
    executeStep: async ({ job, step, claimSteering, acknowledgeSteering }) => {
      if (step.kind === 'verify' || step.kind === 'finalize') {
        const text = fs.readFileSync(report, 'utf8')
        assert.equal(text, '**EUR 27.00**')
        return { ok: true, output: { text } }
      }
      executions.push([job.id, step.id])
      assert.equal(job.prompt, prompt)
      const { leaseId, messages } = claimSteering()
      if (!messages.length) {
        return { ok: false, paused: true, truncated: true, output: { text: '' },
          clarification: { question: 'Which currency?', options: ['EUR', 'USD'] } }
      }
      assert.deepEqual(messages.map(message => message.content), [answer])
      const [currency, style] = messages[0].content.split('. ')
      const total = JSON.parse(fs.readFileSync(source, 'utf8')).reduce((sum, row) => sum + row.cents, 0)
      const value = currency + ' ' + (total / 100).toFixed(2)
      const text = style.includes('bold') ? '**' + value + '**' : value
      fs.writeFileSync(report, text, { flag: 'wx' })
      assert.equal(acknowledgeSteering(leaseId), 1)
      return { ok: true, output: { text } }
    },
  })
  const { id } = await runtime.createJob(prompt, { userId })
  assert.equal(await runtime.runOneTick(), true)
  const paused = runtime.getJob(id, { userId })
  assert.equal(paused.status, 'waiting')
  assert.equal(paused.events.at(-1).payload.clarification.question, 'Which currency?')
  assert.equal(await runtime.runOneTick(), false)
  assert.equal(fs.existsSync(report), false)
  assert.equal(runtime.steerJob(id, { userId, content: answer }).accepted, true)
  await runtime.drain()
  const completed = runtime.getJob(id, { userId })
  assert.equal(completed.status, 'completed', completed.error)
  assert.deepEqual(executions, [[id, paused.steps[0].id], [id, paused.steps[0].id]])
  const events = completed.events.map(event => event.type)
  const expected = ['awaiting_user', 'user_response_received', 'steering_queued', 'steering_consumed']
  assert.deepEqual(events.filter(type => expected.includes(type)), expected)
  assert.equal(fs.readFileSync(source, 'utf8'), input)
  assert.equal(fs.readFileSync(report, 'utf8'), '**EUR 27.00**')
  assert.equal(completed.steps[0].output.text, '**EUR 27.00**')
})
