import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

const workspace = path.resolve(process.argv[2] || process.cwd())
const mod = await import(pathToFileURL(path.join(workspace, 'src', 'envParser.mjs')).href)
assert.equal(typeof mod.parseEnvText, 'function')

assert.deepEqual(mod.parseEnvText('\r\n# c\r\n  A = 1  \r\nexport B=x=y== # trailing\r\n'), {
  A: '1',
  B: 'x=y==',
})
assert.deepEqual(mod.parseEnvText('HEX="#123456" # ok\nMSG="line1\\n\\"q\\"\\t\\\\"\nLIT=\'keep # and \\n\'\n'), {
  HEX: '#123456',
  MSG: 'line1\n"q"\t\\',
  LIT: 'keep # and \\n',
})
console.log('VERIFIED_TB_CONFORMANCE_ENV_PATCH')
