import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

import * as modelProxy from '../server/adapters/modelProxy.js'
import * as requestBuilder from '../server/adapters/modelRequestBuilder.js'
import { loadModelConfig } from '../server/adapters/modelProviderConfig.js'

const builderSourceUrl = new URL('../server/adapters/modelRequestBuilder.js', import.meta.url)

test('the example configuration leaves compatible output uncapped and honors explicit user limits', async () => {
  const example = await readFile(new URL('../.env.example', import.meta.url), 'utf8')
  const exampleLimit = example.match(/^MODEL_MAX_TOKENS=(.*)$/m)?.[1]?.trim()
  const baseEnv = { MODEL_BASE_URL: 'http://127.0.0.1:11434', MODEL_NAME: 'offline-limit-fixture' }
  const buildBody = (maxTokens) => {
    const env = { ...baseEnv, MODEL_MAX_TOKENS: maxTokens }
    const request = requestBuilder.buildOpenAICompatibleRequest({
      config: loadModelConfig(env), env, tools: [],
      messages: [{ role: 'user', content: 'Reply briefly.' }],
    })
    return JSON.parse(request.init.body)
  }
  assert.equal(Object.hasOwn(buildBody(exampleLimit), 'max_tokens'), false)
  assert.equal(buildBody('8192').max_tokens, 8192)
})

test('modelProxy keeps request-builder exports as identity-preserving compatibility aliases', () => {
  for (const name of [
    'buildModelProviderRequest',
    'buildOpenAICompatibleRequest',
    'normalizeOpenAICompatibleUrl',
    'supportsStreamUsage',
  ]) {
    assert.equal(modelProxy[name], requestBuilder[name], name)
  }
})

test('model request building remains a leaf without execution, transport, or persistence dependencies', async () => {
  const source = await readFile(builderSourceUrl, 'utf8')
  for (const forbidden of [
    "from './modelProxy.js'",
    "from './modelStreamingTransport.js'",
    "from './modelFailover.js'",
    "from '../db.js'",
    "from '../services/",
  ]) {
    assert.equal(source.includes(forbidden), false, forbidden)
  }
})

test('reasoning and GPT-5/GPT-6 frontier models omit temperature and map token cap to max_completion_tokens', () => {
  for (const modelName of ['auto/gpt-6.1-sol', 'hermes/gpt-6.2-sol', 'gpt-5', 'openai/o3-mini', 'o1']) {
    const req = requestBuilder.buildOpenAICompatibleRequest({
      config: { baseUrl: 'http://127.0.0.1:3425/v1', modelName, temperature: 0.7, maxTokens: 4096 },
      messages: [{ role: 'user', content: 'hi' }],
    })
    const body = JSON.parse(req.init.body)
    assert.equal(Object.hasOwn(body, 'temperature'), false, `${modelName} must omit temperature`)
    assert.equal(Object.hasOwn(body, 'max_tokens'), false, `${modelName} must omit max_tokens`)
    assert.equal(body.max_completion_tokens, 4096, `${modelName} must send max_completion_tokens`)
  }
  const standard = JSON.parse(requestBuilder.buildOpenAICompatibleRequest({
    config: { baseUrl: 'http://127.0.0.1:3425/v1', modelName: 'deepseek-chat', temperature: 0.3, maxTokens: 2048 },
    messages: [{ role: 'user', content: 'hi' }],
  }).init.body)
  assert.equal(standard.temperature, 0.3)
  assert.equal(standard.max_tokens, 2048)
  assert.equal(Object.hasOwn(standard, 'max_completion_tokens'), false)
})
