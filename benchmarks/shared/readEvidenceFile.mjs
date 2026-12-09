import fs from 'node:fs/promises'
import { createHash } from 'node:crypto'

const MAX_REPORT_BYTES = 16 * 1024 * 1024

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

export async function readEvidenceFile(file) {
  try {
    const stat = await fs.lstat(file)
    if (!stat.isFile() || stat.size > MAX_REPORT_BYTES) return null
    const bytes = await fs.readFile(file)
    if (bytes.length > MAX_REPORT_BYTES) return null
    return { report: JSON.parse(bytes.toString('utf8')), sha256: sha256(bytes) }
  } catch {
    return null
  }
}
