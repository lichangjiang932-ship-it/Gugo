import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'
import { parseExpressionAt } from 'acorn'

function hashSeed(text) {
  let h = 2166136261 >>> 0
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function deterministicShuffle(items, seedString) {
  const arr = items.slice()
  const next = mulberry32(hashSeed(seedString))
  for (let i = arr.length - 1; i > 0; i -= 1) {
    const j = Math.floor(next() * (i + 1))
    const tmp = arr[i]
    arr[i] = arr[j]
    arr[j] = tmp
  }
  return arr
}

function unwrapSweBenchRow(raw) {
  return raw && typeof raw === 'object' && raw.row && typeof raw.row === 'object' ? raw.row : raw
}

export function normalizeSweBenchInstance(raw) {
  const row = unwrapSweBenchRow(raw)
  if (!row || typeof row !== 'object') {
    throw new Error('SWE-bench instance must be a JSON object')
  }
  const instanceId = String(row.instance_id || '').trim()
  const repo = String(row.repo || '').trim()
  const baseCommit = String(row.base_commit || '').trim()
  const problemStatement = String(row.problem_statement || '').trim()
  if (!instanceId || !repo || !baseCommit || !problemStatement) {
    throw new Error(`Invalid SWE-bench instance "${instanceId || '<missing>'}": requires instance_id, repo, base_commit, problem_statement`)
  }
  return {
    instance_id: instanceId,
    repo,
    base_commit: baseCommit,
    problem_statement: problemStatement,
    hints_text: typeof row.hints_text === 'string' ? row.hints_text : '',
    test_patch: typeof row.test_patch === 'string' ? row.test_patch : '',
    version: row.version !== undefined && row.version !== null ? String(row.version) : '',
    environment_setup_commit: typeof row.environment_setup_commit === 'string' ? row.environment_setup_commit : '',
    FAIL_TO_PASS: row.FAIL_TO_PASS ?? [],
    PASS_TO_PASS: row.PASS_TO_PASS ?? [],
  }
}

/** Retain upstream fields for the scorer; only the solver should use the narrowed rows. */
export function parseSweBenchDatasetRows(text, sourceHint = 'dataset.jsonl') {
  const trimmed = String(text || '').trim()
  if (!trimmed) throw new Error(`SWE-bench dataset is empty: ${sourceHint}`)
  let parsed
  try { parsed = JSON.parse(trimmed) } catch { /* try JSONL */ }
  if (parsed === undefined) {
    return trimmed.split(/\r?\n/u).filter(line => line.trim()).map(line => unwrapSweBenchRow(JSON.parse(line)))
  }
  const records = Array.isArray(parsed) ? parsed
    : Array.isArray(parsed?.rows) ? parsed.rows
      : Array.isArray(parsed?.instances) ? parsed.instances : [parsed]
  return records.map(unwrapSweBenchRow)
}

export function parseSweBenchDatasetText(text, sourceHint = 'dataset.jsonl') {
  return parseSweBenchDatasetRows(text, sourceHint).map(normalizeSweBenchInstance)
}

export async function loadSweBenchDatasetRows(filePath) {
  const resolved = path.resolve(filePath)
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(await fs.readFile(resolved))
  return parseSweBenchDatasetRows(raw, resolved)
}

export async function loadSweBenchDataset(filePath) {
  return (await loadSweBenchDatasetRows(filePath)).map(normalizeSweBenchInstance)
}

/** Stable keys and no characters Python's str.splitlines would treat as record boundaries. */
export function encodeScoringJsonl(rows) {
  const sortObject = (_key, value) => (value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)
  const encode = row => JSON.stringify(row, sortObject)
    .replace(/[\u0085\u2028\u2029]/gu, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
  return `${rows.map(encode).join('\n')}\n`
}

export function computeSubsetFingerprint(instances = []) {
  const hash = createHash('sha256')
  const ids = instances.map((item) => String(item.instance_id)).sort((a, b) => a.localeCompare(b, 'en'))
  for (const id of ids) hash.update(`${id}\n`)
  return hash.digest('hex')
}

export function selectStratifiedSubset(instances, {
  size = 100,
  seed = 'gugo-swebench-verified-100-v1',
} = {}) {
  const list = Array.isArray(instances) ? instances.slice() : []
  const sorted = list.sort((a, b) => a.instance_id.localeCompare(b.instance_id, 'en'))
  const requested = Number(size) || 0

  if (requested <= 0 || requested >= sorted.length) {
    const repoDistribution = {}
    for (const item of sorted) {
      repoDistribution[item.repo] = (repoDistribution[item.repo] || 0) + 1
    }
    return {
      instances: sorted,
      subsetPolicy: 'full',
      seed,
      subsetFingerprint: computeSubsetFingerprint(sorted),
      repoDistribution,
    }
  }

  const byRepo = new Map()
  for (const item of sorted) {
    const group = byRepo.get(item.repo) || []
    group.push(item)
    byRepo.set(item.repo, group)
  }
  const repos = [...byRepo.keys()].sort((a, b) => a.localeCompare(b, 'en'))

  const allocations = new Map()
  const remainders = []
  let assigned = 0

  for (const repo of repos) {
    const group = byRepo.get(repo)
    const exact = (group.length / sorted.length) * requested
    const floor = Math.min(group.length, requested >= repos.length ? Math.max(1, Math.floor(exact)) : Math.floor(exact))
    allocations.set(repo, floor)
    assigned += floor
    remainders.push({ repo, remainder: exact - floor, capacity: group.length })
  }

  // If minimum-1 allocation slightly exceeded requested (only possible when requested == repos.length), trim largest.
  while (assigned > requested) {
    const reducible = repos
      .filter((repo) => allocations.get(repo) > 1)
      .sort((a, b) => allocations.get(b) - allocations.get(a) || a.localeCompare(b, 'en'))
    if (!reducible.length) break
    allocations.set(reducible[0], allocations.get(reducible[0]) - 1)
    assigned -= 1
  }

  remainders.sort((a, b) => b.remainder - a.remainder || a.repo.localeCompare(b.repo, 'en'))
  for (const entry of remainders) {
    if (assigned >= requested) break
    if (allocations.get(entry.repo) < entry.capacity) {
      allocations.set(entry.repo, allocations.get(entry.repo) + 1)
      assigned += 1
    }
  }

  // Fill any residual slots deterministically across repos with remaining capacity.
  for (const repo of repos) {
    if (assigned >= requested) break
    const cap = byRepo.get(repo).length
    while (assigned < requested && allocations.get(repo) < cap) {
      allocations.set(repo, allocations.get(repo) + 1)
      assigned += 1
    }
  }

  const chosen = []
  const repoDistribution = {}
  for (const repo of repos) {
    const count = allocations.get(repo) || 0
    if (count <= 0) continue
    const shuffled = deterministicShuffle(byRepo.get(repo), `${seed}::${repo}`)
    const picked = shuffled.slice(0, count)
    chosen.push(...picked)
    repoDistribution[repo] = picked.length
  }
  chosen.sort((a, b) => a.instance_id.localeCompare(b.instance_id, 'en'))

  return {
    instances: chosen,
    subsetPolicy: `stratified_${requested}_seed_${seed}`,
    seed,
    subsetFingerprint: computeSubsetFingerprint(chosen),
    repoDistribution,
  }
}

function parsePredictionJson(text, where) {
  let value, expression
  try {
    value = JSON.parse(text)
    expression = parseExpressionAt(text, 0, { ecmaVersion: 'latest' })
  } catch {
    throw new Error(`Invalid SWE-bench prediction JSON ${where}`)
  }
  // JSON.parse alone silently keeps the last value for duplicate keys. Inspect the
  // parsed JSON syntax as well, including escaped spellings of the same key.
  const pending = [expression]
  while (pending.length) {
    const node = pending.pop()
    if (node.type === 'ArrayExpression') {
      for (const element of node.elements) pending.push(element)
    } else if (node.type === 'ObjectExpression') {
      const keys = new Set()
      for (const property of node.properties) {
        if (keys.has(property.key.value)) throw new Error(`Duplicate SWE-bench prediction JSON key ${where}`)
        keys.add(property.key.value)
        pending.push(property.value)
      }
    }
  }
  return value
}

/** Read the prediction formats accepted by the upstream evaluator, without silent key overwrites. */
export function parseSweBenchPredictions(text, { jsonFile = false } = {}) {
  if (!jsonFile) {
    const entries = []
    for (const [index, line] of text.split(/\r?\n/u).entries()) {
      if (line.trim()) entries.push([null, parsePredictionJson(line, `at line ${index + 1}`)])
    }
    return { inputPredictionFormat: 'jsonl', entries }
  }
  const value = parsePredictionJson(text, 'file')
  if (Array.isArray(value)) return { inputPredictionFormat: 'json_array', entries: value.map(row => [null, row]) }
  if (value && typeof value === 'object') return { inputPredictionFormat: 'json_map', entries: Object.entries(value) }
  throw new Error('SWE-bench prediction JSON must be an array or an instance-ID map')
}

export function validatePredictionRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new Error('SWE-bench prediction must be an object')
  }
  const keys = Object.keys(record).sort()
  if (keys.length !== 3 || keys[0] !== 'instance_id' || keys[1] !== 'model_name_or_path' || keys[2] !== 'model_patch') {
    throw new Error(`SWE-bench prediction must contain exact keys [instance_id, model_name_or_path, model_patch], got [${keys.join(', ')}]`)
  }
  if (typeof record.instance_id !== 'string' || !record.instance_id.trim()) {
    throw new Error('prediction.instance_id must be a non-empty string')
  }
  if (typeof record.model_name_or_path !== 'string' || !record.model_name_or_path.trim()) {
    throw new Error('prediction.model_name_or_path must be a non-empty string')
  }
  if (typeof record.model_patch !== 'string') {
    throw new Error('prediction.model_patch must be a string')
  }
  return record
}

export function formatPredictionJsonlLine({ instance_id, model_name_or_path, model_patch }) {
  const record = validatePredictionRecord({
    instance_id: String(instance_id || '').trim(),
    model_name_or_path: String(model_name_or_path || '').trim(),
    model_patch: typeof model_patch === 'string' ? model_patch : '',
  })
  return JSON.stringify(record)
}
