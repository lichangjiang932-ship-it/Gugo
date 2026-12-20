export const EXTENDED_COMMAND_PROFILES = Object.freeze([
  { pattern: /^(?:(?:\.?[\\/])?vendor[\\/]bin[\\/])?phpunit(?:\.bat)?((?:\s+[^\r\n]*)?)$/iu, kind: 'test', family: 'phpunit', cwdMarkers: ['.'] },
  { pattern: /^(?:bundle\s+exec\s+)?rspec((?:\s+[^\r\n]*)?)$/iu, kind: 'test', family: 'rspec', cwdMarkers: ['.'] },
  { pattern: /^(?:bundle\s+exec\s+)?rubocop((?:\s+[^\r\n]*)?)$/iu, kind: 'lint', family: 'rubocop', cwdMarkers: ['.'] },
  { pattern: /^swift\s+test((?:\s+[^\r\n]*)?)$/iu, kind: 'test', family: 'swift-test', cwdMarkers: ['.'] },
  { pattern: /^swift\s+build((?:\s+[^\r\n]*)?)$/iu, kind: 'build', family: 'swift-build', cwdMarkers: ['.'] },
  { pattern: /^swiftlint(?:\s+lint)?((?:\s+[^\r\n]*)?)$/iu, kind: 'lint', family: 'swiftlint', cwdMarkers: ['.'] },
  { pattern: /^xcodebuild\s+test((?:\s+[^\r\n]*)?)$/iu, kind: 'test', family: 'xcodebuild-test', cwdMarkers: ['.'] },
  { pattern: /^ktlint((?:\s+[^\r\n]*)?)$/iu, kind: 'lint', family: 'ktlint', cwdMarkers: ['.'] },
  { pattern: /^detekt((?:\s+[^\r\n]*)?)$/iu, kind: 'lint', family: 'detekt', cwdMarkers: ['.'] },
  { pattern: /^sbt\s+test((?:\s+[^\r\n]*)?)$/iu, kind: 'test', family: 'sbt-test', cwdMarkers: ['.'] },
  { pattern: /^(?:bazel|bazelisk)\s+test((?:\s+[^\r\n]*)?)$/iu, kind: 'test', family: 'bazel-test', cwdMarkers: ['//...', '...'] },
  { pattern: /^(?:bazel|bazelisk)\s+build((?:\s+[^\r\n]*)?)$/iu, kind: 'build', family: 'bazel-build', cwdMarkers: ['//...', '...'] },
  { pattern: /^ctest((?:\s+[^\r\n]*)?)$/iu, kind: 'test', family: 'ctest', cwdMarkers: ['.'] },
  { pattern: /^cmake\s+--build((?:\s+[^\r\n]*)?)$/iu, kind: 'build', family: 'cmake-build', cwdMarkers: ['.'] },
  { pattern: /^meson\s+test((?:\s+[^\r\n]*)?)$/iu, kind: 'test', family: 'meson-test', cwdMarkers: ['.'] },
  { pattern: /^(?:dart|flutter)\s+test((?:\s+[^\r\n]*)?)$/iu, kind: 'test', family: 'dart-test', cwdMarkers: ['.'] },
  { pattern: /^(?:dart|flutter)\s+analyze((?:\s+[^\r\n]*)?)$/iu, kind: 'lint', family: 'dart-analyze', cwdMarkers: ['.'] },
  { pattern: /^flutter\s+build((?:\s+[^\r\n]*)?)$/iu, kind: 'build', family: 'flutter-build', cwdMarkers: ['.'] },
  { pattern: /^mix\s+test((?:\s+[^\r\n]*)?)$/iu, kind: 'test', family: 'mix-test', cwdMarkers: ['.'] },
  { pattern: /^busted((?:\s+[^\r\n]*)?)$/iu, kind: 'test', family: 'busted', cwdMarkers: ['.'] },
  { pattern: /^(?:dotnet\s+)?msbuild((?:\s+[^\r\n]*)?)$/iu, kind: 'build', family: 'msbuild', cwdMarkers: ['.'] },
])

export const NON_VERDICT_OR_MUTATING_ARGUMENT = /(?:^|\s)(?:--if-present|--help|-h|--version|--collect-only|--co|--list|--list-tests|--listtests|--show-config|--showconfig|--show-files|--show-settings|--setup-only|--fixtures(?:-per-test)?|--clear-cache|--clearcache|--pass-with-no-tests|--passwithnotests|--no-run|--print-config|--env-info|--dry-run|--fix(?:-only)?|--write|--install-types|--update(?:snapshot)?|--bless|--accept|--cache(?:-clear|-location)?|--add-noqa|--coverage(?:directory)?|--output(?:file)?|-o|--junitxml|--cov-report|--basetemp|--test-reporter-destination|--results-directory|--logger|--log-file)(?:[=\s]|$)|(?:^|\s)-u(?:\s|$)|(?:^|\s)-D(?:skipTests|maven\.test\.skip)(?:=true)?(?:\s|$)|(?:^|\s)(?:-x|--exclude-task)\s+test(?:\s|$)|(?:^|\s)-list(?:[=\s]|$)/iu
export const MAKE_NON_VERDICT_OR_MUTATING_ARGUMENT = /(?:^|\s)(?:-n|-q|-t|--just-print|--recon|--question|--touch)(?:\s|$)/iu

export const PACKAGE_SCRIPT_ARGUMENTS = Object.freeze({
  selectorOptions: [
    '--workspace', '-w', '--filter', '--project', '--selectprojects',
    '--testnamepattern', '--testpathpattern', '--testpathpatterns',
    '--runtestsbypath', '--findrelatedtests', '--changedsince', '--shard',
    '--config', '-c', '--environment',
  ],
  pathSelectorOptions: [
    '--workspace', '-w', '--filter', '--project', '--runtestsbypath',
    '--findrelatedtests', '--config', '-c',
  ],
  valueOptions: [
    '--maxworkers', '--max-workers', '--maxconcurrency', '--testtimeout',
    '--hooktimeout', '--pool', '--pooloptions',
    '--reporter', '--timeout',
    '--concurrency', '--test-threads',
  ],
  optionalValueOptions: ['--bail', '--retry'],
  flagOptions: ['--runinband', '--ci', '--run', '--silent', '--verbose'],
})

export const PYTEST_ARGUMENTS = Object.freeze({
  selectorOptions: ['-k', '-m', '--ignore', '--ignore-glob', '--deselect', '-c'],
  selectorFlags: ['--lf', '--last-failed', '--ff', '--failed-first', '--sw', '--stepwise'],
  pathSelectorOptions: ['-c'],
  valueOptions: [
    '--maxfail', '--tb', '-n', '--dist', '--durations', '--timeout',
    '--basetemp', '--rootdir', '--confcutdir', '--capture', '--color',
  ],
  flagOptions: [
    '-q', '--quiet', '-v', '--verbose', '-s', '-x', '--exitfirst',
    '--disable-warnings', '--strict-markers', '--strict-config',
  ],
})

export const JEST_ARGUMENTS = Object.freeze({
  selectorOptions: [
    '-t', '--testnamepattern', '--testpathpattern', '--testpathpatterns',
    '--runtestsbypath', '--project', '--selectprojects', '--findrelatedtests',
    '--changedsince', '--shard',
  ],
  selectorFlags: ['--onlychanged', '-o', '--lastcommit', '--changedfileswithancestor'],
  pathSelectorOptions: ['--testpathpattern', '--testpathpatterns', '--runtestsbypath', '--findrelatedtests', '--project'],
  valueOptions: [
    '--maxworkers', '-w', '--maxconcurrency', '--testtimeout', '--hooktimeout',
    '--slowtestthreshold', '--pool', '--pooloptions',
    '--environment', '--reporter', '--sequence',
  ],
  optionalValueOptions: ['--bail', '--retry'],
  flagOptions: [
    '--runinband', '--ci', '--run', '--silent', '--verbose',
    '--detectopenhandles', '--forceexit', '--nostacktrace',
  ],
  cwdValueOptions: {
    '--config': ['jest.config.js', 'jest.config.cjs', 'jest.config.mjs', 'jest.config.ts'],
    '-c': ['jest.config.js', 'jest.config.cjs', 'jest.config.mjs', 'jest.config.ts'],
  },
})

export const VITEST_ARGUMENTS = Object.freeze({
  selectorOptions: [
    '-t', '--testnamepattern', '--project', '--related', '--changed', '--shard',
    '--config', '-c', '--environment',
  ],
  pathSelectorOptions: ['--project', '--related', '--config', '-c'],
  valueOptions: [
    '--maxworkers', '--maxconcurrency', '--testtimeout', '--hooktimeout',
    '--slowtestthreshold', '--pool', '--pooloptions', '--reporter', '--sequence',
  ],
  optionalValueOptions: ['--bail', '--retry'],
  flagOptions: ['--run', '--silent', '--reporter=default'],
})

export const NODE_TEST_ARGUMENTS = Object.freeze({
  selectorOptions: ['--test-name-pattern', '--test-skip-pattern', '--test-shard'],
  selectorFlags: ['--test-only'],
  valueOptions: [
    '--test-concurrency', '--test-timeout', '--test-reporter',
    '--test-reporter-destination',
  ],
  flagOptions: ['--test-force-exit'],
})

export const GO_TEST_ARGUMENTS = Object.freeze({
  selectorOptions: ['-run', '-bench', '-fuzz', '-skip'],
  selectorFlags: ['-short'],
  valueOptions: [
    '-p', '-count', '-timeout', '-parallel', '-cpu', '-benchtime', '-vet',
    '-shuffle', '-covermode', '-coverpkg', '-tags', '-mod', '-modfile',
  ],
  flagOptions: ['-v', '-json', '-race', '-failfast', '-cover'],
})

export const CARGO_ARGUMENTS = Object.freeze({
  selectorOptions: [
    '-p', '--package', '--test', '--bin', '--example', '--bench', '--exclude',
  ],
  selectorFlags: [
    '--lib', '--bins', '--tests', '--benches', '--examples', '--ignored',
    '--include-ignored',
  ],
  valueOptions: [
    '-j', '--jobs', '--features', '--profile', '--target',
    '--color', '--message-format', '--test-threads', '--format',
  ],
  flagOptions: [
    '--workspace', '--all', '--all-targets', '--all-features', '--release',
    '--locked', '--offline', '--frozen', '--verbose', '-v', '--quiet', '-q',
    '--nocapture', '--show-output',
  ],
  cwdValueOptions: {
    '--manifest-path': ['cargo.toml', './cargo.toml'],
  },
})

export const DOTNET_ARGUMENTS = Object.freeze({
  selectorOptions: ['--filter', '--framework', '-f', '--runtime', '-r', '--settings', '-s'],
  pathSelectorOptions: ['--settings', '-s'],
  valueOptions: [
    '--configuration', '-c', '--verbosity', '-v', '--logger', '-l',
    '--results-directory', '--test-adapter-path',
    '--blame-hang-timeout', '--arch', '--os', '--maxcpucount', '-m',
  ],
  flagOptions: ['--no-build', '--no-restore', '--nologo', '--interactive'],
})

export const ESLINT_ARGUMENTS = Object.freeze({
  selectorOptions: ['--ignore-pattern', '--config', '-c'],
  pathSelectorOptions: ['--config', '-c'],
  valueOptions: [
    '--ext', '--format', '-f', '--max-warnings', '--parser',
    '--parser-options', '--plugin', '--resolve-plugins-relative-to', '--rule',
    '--rulesdir', '--stdin-filename', '--concurrency',
  ],
  selectorFlags: ['--quiet'],
  flagOptions: ['--no-ignore', '--no-warn-ignored', '--no-error-on-unmatched-pattern'],
})

export const RUFF_ARGUMENTS = Object.freeze({
  selectorOptions: [
    '--select', '--extend-select', '--ignore', '--extend-ignore', '--exclude',
    '--extend-exclude', '--per-file-ignores', '--config',
  ],
  pathSelectorOptions: ['--config'],
  valueOptions: [
    '--target-version', '--line-length', '--output-format',
  ],
  flagOptions: [
    '--preview', '--respect-gitignore', '--no-respect-gitignore',
    '--force-exclude', '--verbose', '--quiet', '--silent',
  ],
})

export const MYPY_ARGUMENTS = Object.freeze({
  selectorOptions: [
    '--package', '-p', '--module', '-m', '--command', '-c', '--config-file',
  ],
  pathSelectorOptions: ['--config-file'],
  valueOptions: [
    '--python-version', '--platform', '--cache-dir',
    '--python-executable', '--custom-typeshed-dir', '--follow-imports',
  ],
  flagOptions: [
    '--strict', '--incremental', '--no-incremental', '--pretty',
    '--show-error-codes', '--hide-error-codes',
  ],
})

export const TSC_ARGUMENTS = Object.freeze({
  selectorOptions: ['--project', '-p'],
  pathSelectorOptions: ['--project', '-p'],
  valueOptions: [
    '--target', '-t', '--module', '-m', '--module-resolution',
    '--jsx', '--lib', '--types', '--type-roots', '--max-node-module-js-depth',
  ],
  optionalValueOptions: ['--pretty'],
  flagOptions: ['--noemit', '--strict', '--incremental'],
})

export const GO_PROJECT_ARGUMENTS = Object.freeze({
  valueOptions: ['-p', '-tags', '-mod', '-modfile', '-gcflags', '-asmflags', '-ldflags'],
  flagOptions: ['-v', '-x', '-race'],
})

export const MAVEN_ARGUMENTS = Object.freeze({
  selectorOptions: [
    '-dtest', '-dit.test', '-dgroups', '-dexcludedgroups', '-dincludes',
    '-dexcludes', '-pl', '--projects', '-rf', '--resume-from',
  ],
  valueOptions: [
    '-s', '--settings', '-gs', '--global-settings',
    '-t', '--toolchains', '-l', '--log-file',
  ],
  flagOptions: ['-q', '--quiet', '-v', '--version', '-ntp', '--no-transfer-progress'],
  cwdValueOptions: {
    '-f': ['pom.xml', './pom.xml'],
    '--file': ['pom.xml', './pom.xml'],
  },
})

export const GRADLE_ARGUMENTS = Object.freeze({
  selectorOptions: ['--tests', '-p', '--project-dir'],
  pathSelectorOptions: ['-p', '--project-dir'],
  valueOptions: [
    '--max-workers', '--console', '--warning-mode', '--configuration-cache-problems',
    '--dependency-verification',
  ],
  flagOptions: ['-q', '--quiet', '-i', '--info', '-s', '--stacktrace', '--scan'],
})

export const MAKE_ARGUMENTS = Object.freeze({
  selectorOptions: ['-c', '--directory'],
  pathSelectorOptions: ['-c', '--directory'],
  valueOptions: ['-j', '--jobs', '-i', '--include-dir'],
  flagOptions: ['-k', '--keep-going', '-s', '--silent', '--no-print-directory'],
  cwdValueOptions: {
    '-f': ['makefile', './makefile', 'Makefile', './Makefile', 'GNUmakefile', './GNUmakefile'],
    '--file': ['makefile', './makefile', 'Makefile', './Makefile', 'GNUmakefile', './GNUmakefile'],
    '--makefile': ['makefile', './makefile', 'Makefile', './Makefile', 'GNUmakefile', './GNUmakefile'],
  },
})

function tokenizeArguments(value) {
  return String(value || '').match(/"[^"\r\n]*"|'[^'\r\n]*'|\S+/gu)?.map((token) => (
    token.replace(/^(?:["'])(.*)(?:["'])$/u, '$1')
  )) || []
}

/** Scan a supported verification CLI profile; unknown switches fail closed as targeted. */
export function scanVerificationArguments(argumentText, {
  selectorOptions = [],
  selectorFlags = [],
  pathSelectorOptions = [],
  valueOptions = [],
  optionalValueOptions = [],
  flagOptions = [],
  cwdValueOptions = {},
} = {}) {
  const toLowerSet = (list) => new Set(list.map((option) => option.toLowerCase()))
  const selectors = toLowerSet(selectorOptions)
  const selectorOnly = toLowerSet(selectorFlags)
  const pathSelectors = toLowerSet(pathSelectorOptions)
  const valued = toLowerSet(valueOptions)
  const optionallyValued = toLowerSet(optionalValueOptions)
  const flags = toLowerSet(flagOptions)
  const cwdValued = new Map(Object.entries(cwdValueOptions).map(([option, values]) => [
    option.toLowerCase(),
    new Set(values.map((value) => String(value).replace(/\\/gu, '/').toLowerCase())),
  ]))
  const positional = []
  const selectorValues = []
  let targeted = false
  const tokens = tokenizeArguments(argumentText)
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token === '--') continue
    const separator = token.indexOf('=')
    const option = (separator >= 0 ? token.slice(0, separator) : token).toLowerCase()
    const inlineValue = separator >= 0 ? token.slice(separator + 1) : ''
    const followingValue = separator < 0 && index + 1 < tokens.length && !tokens[index + 1].startsWith('-')
      ? tokens[index + 1]
      : ''
    if (selectors.has(option)) {
      targeted = true
      if (pathSelectors.has(option) && (inlineValue || followingValue)) selectorValues.push(inlineValue || followingValue)
      if (followingValue) index += 1
      continue
    }
    if (selectorOnly.has(option)) { targeted = true; continue }
    if (cwdValued.has(option)) {
      const optionValue = inlineValue || followingValue
      if (!optionValue || !cwdValued.get(option).has(optionValue.replace(/\\/gu, '/').toLowerCase())) {
        targeted = true
        if (optionValue) selectorValues.push(optionValue)
      }
      if (followingValue) index += 1
      continue
    }
    if (valued.has(option)) {
      if (separator >= 0) { if (separator === token.length - 1) targeted = true }
      else if (followingValue) index += 1
      else targeted = true
      continue
    }
    if (optionallyValued.has(option)) {
      if (separator < 0 && index + 1 < tokens.length && /^(?:true|false|\d+)$/iu.test(tokens[index + 1])) index += 1
      continue
    }
    if (separator < 0 && (flags.has(option) || (flags.has('-v') && /^-v+$/iu.test(token)))) continue
    if (token.startsWith('-')) { targeted = true; continue }
    positional.push(token)
  }
  return { positional, selectorValues, targeted }
}

const SCRIPT_NAME_RE = '((?:test|lint|build|check|typecheck)(?::[a-z0-9][a-z0-9:_-]{0,63})?)'

/** Parse monorepo / workspace runner verification commands (pnpm --filter, npm -w, yarn workspace, turbo, nx). */
export function monorepoCommandCheckDescriptor(value, { normalizeCheckKind, packageScriptFamily }) {
  const pnpmFilter = value.match(
    new RegExp(`^pnpm\\s+(?:(?:-F|--filter)(?:=|\\s+)([^\\s]+)\\s+)+(?:run\\s+)?${SCRIPT_NAME_RE}((?:\\s+[^\\r\\n]*)?)$`, 'iu'),
  )
  if (pnpmFilter) {
    if (/(?:^|\s)-v(?:\s|$)/iu.test(pnpmFilter[3])) return null
    const script = pnpmFilter[2]
    const kind = normalizeCheckKind(script.split(':')[0])
    const args = scanVerificationArguments(pnpmFilter[3], PACKAGE_SCRIPT_ARGUMENTS)
    return { kind, verifierFamily: packageScriptFamily('pnpm', script), coverage: 'targeted', rawTargetPaths: [pnpmFilter[1], ...args.selectorValues, ...args.positional] }
  }
  const npmWs = value.match(
    new RegExp(`^npm\\s+(?:(-w|--workspace)(?:=|\\s+)([^\\s]+)|(--workspaces))\\s+(?:run\\s+)?${SCRIPT_NAME_RE}((?:\\s+[^\\r\\n]*)?)$`, 'iu'),
  )
  if (npmWs) {
    if (/(?:^|\s)-v(?:\s|$)/iu.test(npmWs[5])) return null
    const script = npmWs[4]
    const kind = normalizeCheckKind(script.split(':')[0])
    const args = scanVerificationArguments(npmWs[5], PACKAGE_SCRIPT_ARGUMENTS)
    const isAll = Boolean(npmWs[3])
    const targeted = !isAll || script.includes(':') || args.targeted || args.positional.length > 0
    return {
      kind,
      verifierFamily: packageScriptFamily('npm', script),
      coverage: targeted ? 'targeted' : 'cwd',
      rawTargetPaths: [...(npmWs[2] ? [npmWs[2]] : []), ...args.selectorValues, ...args.positional],
    }
  }
  const yarnWs = value.match(
    new RegExp(`^yarn\\s+workspace\\s+([^\\s]+)\\s+(?:run\\s+)?${SCRIPT_NAME_RE}((?:\\s+[^\\r\\n]*)?)$`, 'iu'),
  )
  if (yarnWs) {
    if (/(?:^|\s)-v(?:\s|$)/iu.test(yarnWs[3])) return null
    const script = yarnWs[2]
    const kind = normalizeCheckKind(script.split(':')[0])
    const args = scanVerificationArguments(yarnWs[3], PACKAGE_SCRIPT_ARGUMENTS)
    return { kind, verifierFamily: packageScriptFamily('yarn', script), coverage: 'targeted', rawTargetPaths: [yarnWs[1], ...args.selectorValues, ...args.positional] }
  }
  const turbo = value.match(
    new RegExp(`^turbo\\s+(?:run\\s+)?${SCRIPT_NAME_RE}((?:\\s+[^\\r\\n]*)?)$`, 'iu'),
  )
  if (turbo) {
    const script = turbo[1]
    const kind = normalizeCheckKind(script.split(':')[0])
    const args = scanVerificationArguments(turbo[2], PACKAGE_SCRIPT_ARGUMENTS)
    const targeted = script.includes(':') || args.targeted || args.positional.length > 0
    return { kind, verifierFamily: `turbo:${script.toLowerCase()}`, coverage: targeted ? 'targeted' : 'cwd', rawTargetPaths: [...args.selectorValues, ...args.positional] }
  }
  const nxRun = value.match(
    new RegExp(`^nx\\s+run\\s+([a-z0-9_./@-]+):${SCRIPT_NAME_RE}((?:\\s+[^\\r\\n]*)?)$`, 'iu'),
  )
  const nxDirect = !nxRun && value.match(
    new RegExp(`^nx\\s+${SCRIPT_NAME_RE}\\s+([a-z0-9_./@-]+)((?:\\s+[^\\r\\n]*)?)$`, 'iu'),
  )
  const nxAffected = !nxRun && !nxDirect && value.match(
    new RegExp(`^nx\\s+affected\\s+(?:-t|--target)(?:=|\\s+)${SCRIPT_NAME_RE}((?:\\s+[^\\r\\n]*)?)$`, 'iu'),
  )
  if (nxRun || nxDirect || nxAffected) {
    const script = nxRun ? nxRun[2] : nxDirect ? nxDirect[1] : nxAffected[1]
    const project = nxRun ? nxRun[1] : nxDirect ? nxDirect[2] : ''
    const rest = nxRun ? nxRun[3] : nxDirect ? nxDirect[3] : nxAffected[2]
    const kind = normalizeCheckKind(script.split(':')[0])
    const args = scanVerificationArguments(rest, PACKAGE_SCRIPT_ARGUMENTS)
    return { kind, verifierFamily: `nx:${script.toLowerCase()}`, coverage: 'targeted', rawTargetPaths: [...(project ? [project] : []), ...args.selectorValues, ...args.positional] }
  }
  return null
}

const MAX_TARGET_PATHS = 16

function normalizeTargetPath(value) {
  const normalized = String(value || '').trim().replace(/\\/gu, '/').replace(/^\.\//u, '')
  if (!normalized
    || ['.', './...'].includes(normalized)
    || /[*?{}[\]$]/u.test(normalized)
    || normalized.split('/').includes('..')) return ''
  const withoutRecursiveSuffix = normalized.replace(/\/\.\.\.$/u, '')
  const segments = withoutRecursiveSuffix.split('/').filter(Boolean)
  if (segments.length === 0) return ''
  if (segments.length >= 2 && ['apps', 'modules', 'packages', 'services'].includes(segments[0])) {
    return segments.slice(0, 2).join('/')
  }
  const last = segments.at(-1)
  return /\.[a-z0-9_-]{1,12}$/iu.test(last) && segments.length > 1
    ? segments.slice(0, -1).join('/')
    : withoutRecursiveSuffix
}

export function normalizedTargetPaths(values) {
  const paths = new Set()
  for (const value of values) {
    const normalized = normalizeTargetPath(value)
    if (!normalized) continue
    paths.add(normalized)
    // An empty targeted-path list is interpreted conservatively by the
    // attribution layer as "any mutation in this cwd may invalidate it".
    // Prefer that fail-closed meaning over retaining only the first paths and
    // silently treating later selected targets as unrelated.
    if (paths.size > MAX_TARGET_PATHS) return []
  }
  return [...paths]
}

export function buildToolGoal(value, executablePattern, options = {}) {
  const match = value.match(executablePattern)
  if (!match) return null
  const { positional, selectorValues, targeted } = scanVerificationArguments(match[1], options)
  if (positional.length !== 1) return ''
  const goal = positional[0].toLowerCase()
  const coverage = targeted ? 'targeted' : 'cwd'
  const targetPaths = normalizedTargetPaths(selectorValues)
  if (goal === 'test') return { kind: 'test', coverage, targetPaths }
  if (['lint', 'checkstyle:check'].includes(goal)) return { kind: 'lint', coverage, targetPaths }
  if (goal === 'typecheck') return { kind: 'typecheck', coverage, targetPaths }
  if (['build', 'package', 'assemble', 'compile'].includes(goal)) {
    return { kind: 'build', coverage, targetPaths }
  }
  if (['check', 'verify'].includes(goal)) return { kind: 'check', coverage, targetPaths }
  return null
}

export function commandArgumentAnalysis(argumentText, { cwdMarkers = [], ...options } = {}) {
  const { positional, selectorValues, targeted } = scanVerificationArguments(
    argumentText,
    options,
  )
  const nonCwdPositionals = positional.filter((token) => !cwdMarkers.includes(token))
  const scriptFiles = nonCwdPositionals.filter(file => /\.[cm]?[jt]sx?$/iu.test(file)).slice(0, MAX_TARGET_PATHS)
  return {
    coverage: targeted || nonCwdPositionals.length > 0 ? 'targeted' : 'cwd',
    targetPaths: normalizedTargetPaths([...selectorValues, ...nonCwdPositionals]),
    ...(scriptFiles.length ? { scriptFiles } : {}),
  }
}
