import fs from 'node:fs'

export function loadConfigFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return {}
  const raw = fs.readFileSync(filePath, 'utf8')
  return JSON.parse(raw)
}
