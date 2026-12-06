import { createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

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

export function normalizeSweBenchInstance(raw) {
  const row = raw && typeof raw === 'object' && raw.row && typeof raw.row === 'object' ? raw.row : raw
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

export function parseSweBenchDatasetText(text, sourceHint = 'dataset.jsonl') {
  const trimmed = String(text || '').trim()
  if (!trimmed) throw new Error(`SWE-bench dataset is empty: ${sourceHint}`)
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed)
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.rows)
          ? parsed.rows
          : Array.isArray(parsed?.instances)
            ? parsed.instances
            : [parsed]
      return list.map(normalizeSweBenchInstance)
    } catch {
      // Fall through to JSONL parsing when the file begins with the first JSONL object.
    }
  }
  const instances = []
  for (const line of trimmed.split(/\r?\n/u)) {
    const item = line.trim()
    if (!item) continue
    instances.push(normalizeSweBenchInstance(JSON.parse(item)))
  }
  if (instances.length === 0) throw new Error(`No SWE-bench instances found in ${sourceHint}`)
  return instances
}

export async function loadSweBenchDataset(filePath) {
  const resolved = path.resolve(filePath)
  const raw = await fs.readFile(resolved, 'utf8')
  return parseSweBenchDatasetText(raw, resolved)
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
