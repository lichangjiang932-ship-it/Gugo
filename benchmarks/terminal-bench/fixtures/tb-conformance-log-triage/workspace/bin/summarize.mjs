import fs from 'node:fs'

const [inputPath, outputPath] = process.argv.slice(2)
const raw = fs.readFileSync(inputPath, 'utf8')
// Buggy stub: crashes on malformed JSON and omits p95 + error5xxRate
const records = raw.split('\n').map((line) => JSON.parse(line))
fs.writeFileSync(outputPath, JSON.stringify({ totalValid: records.length, services: {} }, null, 2))
