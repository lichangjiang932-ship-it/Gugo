import fs from 'node:fs'

export function appendWalRecord(walPath, record) {
  fs.appendFileSync(walPath, JSON.stringify(record) + '\n', 'utf8')
}

export function readWalRecords(walPath) {
  if (!fs.existsSync(walPath)) return []
  const raw = fs.readFileSync(walPath, 'utf8')
  const lines = raw.split('\n').filter(Boolean)
  // BUG: crashes on truncated trailing partial WAL frame instead of discarding incomplete tail
  return lines.map((line) => JSON.parse(line))
}
