import assert from 'node:assert/strict'
import test from 'node:test'
import { parseEnvText } from '../src/envParser.mjs'

test('parses basic pairs, trims whitespace, ignores blanks and full-line comments', () => {
  const out = parseEnvText('\n# top comment\n  HOST = 127.0.0.1  \nPORT=8080\n')
  assert.deepEqual(out, { HOST: '127.0.0.1', PORT: '8080' })
})

test('preserves = inside values and supports export prefix', () => {
  const out = parseEnvText('export TOKEN=abc=def==\nDATABASE_URL=postgres://u:p@h/db?sslmode=require&pool=5\n')
  assert.deepEqual(out, {
    TOKEN: 'abc=def==',
    DATABASE_URL: 'postgres://u:p@h/db?sslmode=require&pool=5',
  })
})

test('strips unquoted inline comments while keeping # inside quotes', () => {
  const out = parseEnvText([
    'MODE=prod # active mode',
    'COLOR="#ff00aa" # hex color',
    "LITERAL='keep # hash and \\n raw' # trailing comment",
  ].join('\n'))
  assert.deepEqual(out, {
    MODE: 'prod',
    COLOR: '#ff00aa',
    LITERAL: 'keep # hash and \\n raw',
  })
})

test('unescapes double-quoted sequences without altering single quotes', () => {
  const out = parseEnvText('GREETING="hello\\n\\"world\\"\\t\\\\"\nRAW=\'a\\nb\'\n')
  assert.deepEqual(out, {
    GREETING: 'hello\n"world"\t\\',
    RAW: 'a\\nb',
  })
})
