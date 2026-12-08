#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const root = process.cwd()
if (!fs.existsSync(path.join(root, '.githooks', 'pre-commit'))) {
  process.exit(0)
}

try {
  execFileSync('git', ['rev-parse', '--git-dir'], { cwd: root, stdio: 'ignore' })
  execFileSync('git', ['config', 'core.hooksPath', '.githooks'], { cwd: root, stdio: 'ignore' })
} catch {
  // Non-git environment (Docker build, release tarball, etc.): safely no-op.
}
