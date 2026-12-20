#!/usr/bin/env node
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { CliError, CliUsageError } from './cli/errors.js'
import { resolveCommandHelp, SERVER_COMMAND_OPTIONS } from './cli/commandHelp.js'
import { cmdConfig } from './cli/configCommand.js'
import { parseCliRuntimeArgs, resolveCliRuntimeSelection } from './cli/runtimeSelection.js'
import { cmdDoctorHeadless, parseDoctorArgs } from './cli/headlessDoctor.js'
import { cmdTrace } from './cli/traceCommand.js'
import { cmdGoal } from './cli/goalCommand.js'
import { cmdMemory } from './cli/memoryCommand.js'
import { cmdUsage } from './cli/usageCommand.js'
import { startInteractiveSession } from './cli/interactiveSession.js'
import { loadBuiltinHeadlessRuntime } from './cli/headlessRuntimeLoader.js'
import { createRunInteractionPorts } from './cli/runInteractionPorts.js'
import { createRunTerminalObserver } from './cli/runDiagnostics.js'
import { resolveRunDeadlineOutcome } from './cli/runDeadline.js'
import {
  createRunOutputFormatter,
  formatRunError,
  normalizeRunOutputFormat,
} from './cli/runOutput.js'
import {
  cmdAgentList,
  cmdDoctor,
  cmdLogin,
  cmdModelList,
  cmdSessionList,
  cmdSessionSearch,
  cmdSessionShow,
  cmdSkillList,
  cmdStatus,
  cmdVerify,
  parseCommandFlags,
  sessionShowArgs,
} from './cli/serverCommands.js'
import { collectAttachmentRequests } from './cli/cliAttachments.js'
import { TURN_TOOL_ALLOWLIST_LIMIT, validTurnToolAllowlist } from '../shared/turnToolAllowlist.js'
import { EDIT_EXISTING_PATHS_LIMIT, isExistingFileEditScope, validEditExistingPaths } from '../shared/existingFileEditScope.js'
import { LOG_TO_STDERR, withLogContext } from '../server/utils/logger.js'
import { isHostVerificationToolScope } from '../server/utils/hostVerificationHandoff.js'

export { CliError, CliUsageError }
export { resolveServerUrl } from './cli/serverCommands.js'

const RUN_VALUE_FLAGS = new Set([
  'model', 'provider', 'mode', 'cwd', 'session-id', 'resume', 'timeout', 'output',
  'file', 'image', 'allow-tools', 'edit-existing-paths',
])
/** Value flags that may be repeated; every other one is single-use. */
const RUN_REPEATABLE_VALUE_FLAGS = new Set(['file', 'image'])
const RUN_BOOLEAN_FLAGS = new Map([['progress', 'progress'], ['host-project-tests', 'hostProjectTests']])
const RUN_MODES = new Set(['normal', 'acceptEdits', 'plan', 'bypass'])
const MAX_STDIN_PROMPT_BYTES = 1024 * 1024
const MAX_TIMER_TIMEOUT_MS = 2_147_483_647
const SIGNAL_EXIT_CODES = Object.freeze({ SIGINT: 130, SIGTERM: 143 })
const packageMetadata = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

export const CLI_VERSION = String(packageMetadata.version || '0.0.0')

function parseAllowedTools(value) {
  const names = value.split(',', TURN_TOOL_ALLOWLIST_LIMIT + 1)
  if (!validTurnToolAllowlist(names)) {
    throw new CliUsageError(
      'CLI_ALLOW_TOOLS_INVALID',
      `--allow-tools requires 1–${TURN_TOOL_ALLOWLIST_LIMIT} comma-separated tool names matching [A-Za-z0-9_-]{1,128}`,
    )
  }
  return [...new Set(names)]
}

function parseEditExistingPaths(value) {
  const paths = value.split(',', EDIT_EXISTING_PATHS_LIMIT + 1)
  if (!validEditExistingPaths(paths)) {
    throw new CliUsageError('CLI_EDIT_PATHS_INVALID',
      `--edit-existing-paths requires 1–${EDIT_EXISTING_PATHS_LIMIT} portable workspace-relative paths separated by commas`)
  }
  return [...new Set(paths)].sort()
}

export function parseRunArgs(argv = [], { command = 'run' } = {}) {
  const options = {
    prompt: '',
    model: null,
    modelProviderId: null,
    mode: 'normal',
    modeExplicit: false,
    cwd: process.cwd(),
    cwdExplicit: false,
    sessionId: null,
    resumeTurnId: null,
    timeoutMs: null,
    outputFormat: 'jsonl',
    progress: false,
    files: [],
    images: [],
  }
  const positional = []
  let positionalOnly = false
  const specifiedValueFlags = new Set()
  for (let i = 0; i < argv.length; i++) {
    const raw = String(argv[i])
    if (!positionalOnly && raw === '--') {
      positionalOnly = true
      continue
    }
    if (!positionalOnly && raw.startsWith('--')) {
      const equalAt = raw.indexOf('=')
      const key = raw.slice(2, equalAt >= 0 ? equalAt : undefined)
      if (key === 'allow-tools' && command === 'chat') {
        throw new CliUsageError('CLI_CHAT_ALLOW_TOOLS_UNSUPPORTED', '--allow-tools is only supported by gugo run')
      }
      if (key === 'edit-existing-paths' && command !== 'run') {
        throw new CliUsageError('CLI_CHAT_EDIT_PATHS_UNSUPPORTED', '--edit-existing-paths is only supported by gugo run')
      }
      if (key === 'host-project-tests' && command !== 'run') {
        throw new CliUsageError('CLI_CHAT_HOST_PROJECT_TESTS_UNSUPPORTED', '--host-project-tests is only supported by gugo run')
      }
      if (!RUN_VALUE_FLAGS.has(key) && !RUN_BOOLEAN_FLAGS.has(key)) throw new CliUsageError('CLI_OPTION_UNKNOWN', `unknown run option: --${key}`)
      if (specifiedValueFlags.has(key) && !RUN_REPEATABLE_VALUE_FLAGS.has(key)) {
        throw new CliUsageError('CLI_OPTION_DUPLICATE', `--${key} may only be specified once`)
      }
      specifiedValueFlags.add(key)
      if (RUN_BOOLEAN_FLAGS.has(key)) {
        if (equalAt >= 0) throw new CliUsageError('CLI_OPTION_VALUE_REQUIRED', `--${key} does not take a value`)
        options[RUN_BOOLEAN_FLAGS.get(key)] = true
        continue
      }
      const value = equalAt >= 0 ? raw.slice(equalAt + 1) : argv[++i]
      const normalizedValue = value === undefined ? '' : String(value).trim()
      const explicitAllowToolsValue = key === 'allow-tools' && equalAt >= 0
      if (!normalizedValue || (!explicitAllowToolsValue && String(value).startsWith('--'))) {
        throw new CliUsageError('CLI_OPTION_VALUE_REQUIRED', `--${key} requires a value`)
      }
      if (key === 'allow-tools') options.allowedTools = parseAllowedTools(normalizedValue)
      if (key === 'edit-existing-paths') options.editExistingPaths = parseEditExistingPaths(normalizedValue)
      if (key === 'model') options.model = normalizedValue
      if (key === 'provider') options.modelProviderId = normalizedValue
      if (key === 'mode') {
        options.mode = normalizedValue
        options.modeExplicit = true
      }
      if (key === 'cwd') {
        options.cwd = resolve(normalizedValue)
        options.cwdExplicit = true
      }
      if (key === 'session-id') options.sessionId = normalizedValue
      if (key === 'resume') options.resumeTurnId = normalizedValue
      if (key === 'timeout') options.timeoutMs = resolveRunTimeoutMs(normalizedValue, {})
      if (key === 'output') options.outputFormat = normalizeRunOutputFormat(normalizedValue)
      if (key === 'file') options.files.push(normalizedValue)
      if (key === 'image') options.images.push(normalizedValue)
      continue
    }
    positional.push(raw)
  }
  options.prompt = positional.join(' ').trim()
  if (!RUN_MODES.has(options.mode)) {
    throw new CliUsageError('CLI_MODE_INVALID', 'mode must be one of normal, acceptEdits, plan, bypass')
  }
  if (options.resumeTurnId && options.prompt) {
    throw new CliUsageError('CLI_RESUME_PROMPT_CONFLICT', 'prompt cannot be combined with --resume')
  }
  if (options.resumeTurnId && (options.files.length || options.images.length)) {
    throw new CliUsageError('CLI_RESUME_ATTACHMENT_CONFLICT', 'attachments cannot be combined with --resume')
  }
  if (options.resumeTurnId && options.modeExplicit) {
    throw new CliUsageError(
      'CLI_RESUME_MODE_CONFLICT',
      '--mode cannot be combined with --resume; the persisted turn permission mode is restored',
    )
  }
  if (options.resumeTurnId && options.modelProviderId) {
    throw new CliUsageError(
      'CLI_RESUME_PROVIDER_CONFLICT',
      '--provider cannot be combined with --resume; the persisted model Provider is restored',
    )
  }
  if (options.resumeTurnId && options.model) {
    throw new CliUsageError(
      'CLI_RESUME_MODEL_CONFLICT',
      '--model cannot be combined with --resume; the persisted model is restored',
    )
  }
  if (options.resumeTurnId && options.editExistingPaths !== undefined) {
    throw new CliUsageError('CLI_RESUME_EDIT_PATHS_CONFLICT', '--edit-existing-paths cannot be combined with --resume; the saved file scope is restored')
  }
  if (options.editExistingPaths !== undefined && (!options.cwdExplicit || !isExistingFileEditScope(options.allowedTools, options.editExistingPaths))) {
    throw new CliUsageError('CLI_EDIT_PATH_SCOPE_INVALID',
      '--edit-existing-paths requires --cwd and --allow-tools restricted to file inspection and edit_file')
  }
  if (options.resumeTurnId && options.hostProjectTests) {
    throw new CliUsageError('CLI_RESUME_HOST_PROJECT_TESTS_CONFLICT', '--host-project-tests cannot be combined with --resume')
  }
  if (options.resumeTurnId && options.allowedTools !== undefined) {
    throw new CliUsageError(
      'CLI_RESUME_ALLOW_TOOLS_CONFLICT',
      '--allow-tools cannot be combined with --resume; the persisted turn tool allowlist is restored',
    )
  }
  if (options.hostProjectTests && !isHostVerificationToolScope(options.allowedTools)) {
    throw new CliUsageError('CLI_HOST_PROJECT_TESTS_SCOPE_INVALID',
      '--host-project-tests requires --allow-tools restricted to the file phase, including read_file and a file editor')
  }
  if (options.resumeTurnId && !options.modeExplicit) options.mode = null
  return options
}

export function resolveRunTimeoutMs(optionValue = null, env = process.env) {
  const value = optionValue == null
    ? String(env.GUGO_CLI_RUN_TIMEOUT_MS || '').trim()
    : String(optionValue).trim()
  if (!value) return 0
  if (!/^[1-9]\d*$/u.test(value)) {
    throw new CliUsageError(
      'CLI_RUN_TIMEOUT_INVALID',
      `run timeout must be an integer between 1 and ${MAX_TIMER_TIMEOUT_MS} milliseconds`,
    )
  }
  const timeoutMs = Number(value)
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs > MAX_TIMER_TIMEOUT_MS) {
    throw new CliUsageError(
      'CLI_RUN_TIMEOUT_INVALID',
      `run timeout must be an integer between 1 and ${MAX_TIMER_TIMEOUT_MS} milliseconds`,
    )
  }
  return timeoutMs
}

function requestedRunOutputFormat(argv = []) {
  for (let i = 0; i < argv.length; i++) {
    const raw = String(argv[i])
    if (raw === '--') break
    if (raw === '--output') {
      if (String(argv[i + 1] || '').trim().toLowerCase() === 'text') return 'text'
      i += 1
      continue
    }
    if (raw.startsWith('--output=')) {
      if (raw.slice('--output='.length).trim().toLowerCase() === 'text') return 'text'
    }
  }
  return 'jsonl'
}

export async function readPromptFromStdin(input = process.stdin) {
  let prompt = ''
  for await (const chunk of input) {
    prompt += String(chunk)
    if (Buffer.byteLength(prompt, 'utf8') > MAX_STDIN_PROMPT_BYTES) {
      throw new CliUsageError('CLI_STDIN_TOO_LARGE', 'stdin prompt exceeds 1 MiB')
    }
  }
  return prompt.trim()
}

export async function cmdChat(options, {
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  runTurn = null,
  runtimeCwd = process.cwd(),
  env = process.env,
  signal = null,
  lines = null,
} = {}) {
  if (options.resumeTurnId) {
    throw new CliUsageError(
      'CLI_CHAT_RESUME_CONFLICT',
      'gugo chat keeps its own session; use `gugo run --resume <turnId>` to continue a specific turn',
    )
  }
  if (options.prompt) {
    throw new CliUsageError(
      'CLI_CHAT_PROMPT_CONFLICT',
      `gugo chat takes no prompt argument; drop "${String(options.prompt).slice(0, 40)}" and type it inside the session`,
    )
  }
  return startInteractiveSession({
    options: { ...options, timeoutMs: options.timeoutMs ?? resolveRunTimeoutMs(null, env) },
    stdin, stdout, stderr, runTurn, runtimeCwd, env, signal, lines,
  })
}

export async function cmdRun(argv, {
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  runTurn = null,
  runtimeCwd = process.cwd(),
  env = process.env,
  signal = null,
} = {}) {
  // A run without two live terminals cannot answer an approval prompt. The
  // runtime then denies every approval-requiring tool, and the failure summary
  // must say that instead of reporting a user decision.
  const interactive = stdin.isTTY === true && stderr.isTTY === true
  const output = createRunOutputFormatter({
    format: requestedRunOutputFormat(argv),
    progress: argv.includes('--progress'),
    interactive,
    stdout,
    stderr,
  })
  let timeoutTimer = null
  let timeoutTriggered = false
  let timeoutError = null
  const terminalObserver = createRunTerminalObserver()
  try {
    const options = parseRunArgs(argv)
    const stdinPrompt = stdin.isTTY === true ? '' : await readPromptFromStdin(stdin)
    if (options.resumeTurnId && stdinPrompt) {
      throw new CliUsageError(
        'CLI_RESUME_PROMPT_CONFLICT',
        'piped prompt cannot be combined with --resume',
      )
    }
    if (!options.resumeTurnId) {
      options.prompt = [options.prompt, stdinPrompt].filter(Boolean).join('\n\n')
      if (!options.prompt && !options.files.length && !options.images.length) throw new CliUsageError('PROMPT_REQUIRED', 'prompt is required')
    }
    if (options.files.length > 0 || options.images.length > 0) {
      // A resumed turn replays its own prompt; folding attachments in would invent one.
      if (options.resumeTurnId) {
        throw new CliUsageError(
          'CLI_RESUME_ATTACHMENT_CONFLICT',
          'attachments cannot be combined with --resume',
        )
      }
      // Only the trusted headless host reads files, after establishing the local
      // identity. Bytes become managed attachment IDs, never giant prompt strings.
      options.attachmentRequests = collectAttachmentRequests({ files: options.files, images: options.images })
    }
    const timeoutMs = options.timeoutMs ?? resolveRunTimeoutMs(null, env)
    const timeoutController = timeoutMs > 0 ? new AbortController() : null
    if (timeoutController) {
      timeoutError = new CliError(
        'CLI_RUN_TIMEOUT',
        `run timed out after ${timeoutMs}ms`,
        124,
      )
      timeoutTimer = setTimeout(() => {
        if (signal?.aborted) return
        timeoutTriggered = true
        timeoutController.abort(timeoutError)
      }, timeoutMs)
    }
    const runtimeSignal = timeoutController
      ? (signal ? AbortSignal.any([signal, timeoutController.signal]) : timeoutController.signal)
      : signal
    const runtime = runTurn || await loadBuiltinHeadlessRuntime({ runtimeCwd, env })
    const interactionPorts = createRunInteractionPorts({
      stdin, diagnostics: stderr, signal: runtimeSignal,
    })
    const runtimeOptions = { ...options }
    runtimeOptions.workspaceExplicit = options.cwdExplicit === true
    delete runtimeOptions.cwdExplicit
    delete runtimeOptions.progress
    delete runtimeOptions.outputFormat
    delete runtimeOptions.timeoutMs
    // Raw flags are replaced by the bounded, explicit attachment request list.
    delete runtimeOptions.files
    delete runtimeOptions.images
    let result = await runtime({
      ...runtimeOptions,
      // HTTP credentials belong to a server URL. Headless execution binds to
      // the local runtime/database and must never consume a remote token.
      token: '',
      interactive,
      signal: runtimeSignal,
      onEvent: (event) => {
        terminalObserver.observe(event)
        return output.onEvent(event)
      },
      onToken: () => {},
      onDiagnostic: (message) => stderr.write(`${message}\n`),
      ...interactionPorts,
    })
    if (timeoutTimer) clearTimeout(timeoutTimer)
    if (timeoutTriggered) {
      const outcome = resolveRunDeadlineOutcome({ result, timeoutError,
        observedTerminal: terminalObserver.terminal, terminalConflict: terminalObserver.conflict })
      if (Object.hasOwn(outcome, 'error')) throw outcome.error
      result = outcome.result
    }
    if (timeoutTriggered) stderr.write('[deadline elapsed; preserving the runtime outcome]\n')
    await output.finish(result)
    return output.resolveExitCode(result)
  } catch (error) {
    if (timeoutTimer) clearTimeout(timeoutTimer)
    // A deadline requests cooperative cancellation; it cannot prove that a
    // concurrent persistence, output or unknown-result failure was cancelled.
    const outcome = timeoutTriggered
      ? resolveRunDeadlineOutcome({ error, didThrow: true, timeoutError,
        observedTerminal: terminalObserver.terminal, terminalConflict: terminalObserver.conflict }) : { error }
    if (Object.hasOwn(outcome, 'result')) {
      stderr.write('[deadline elapsed; preserving the runtime outcome]\n')
      await output.finish(outcome.result)
      return output.resolveExitCode(outcome.result)
    }
    await output.writeError(outcome.error)
    return Number.isInteger(outcome.error?.exitCode) ? outcome.error.exitCode : 1
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer)
    await output.dispose()
  }
}

export function createRunShutdownController({
  target = process,
  diagnostics = process.stderr,
  timeoutMs = 5_000,
  forceExit = (exitCode) => target.exit(exitCode),
} = {}) {
  const controller = new AbortController()
  const handlers = new Map()
  let requestedExitCode = null
  let signalCount = 0
  let timer = null
  let disposed = false

  const force = () => forceExit(requestedExitCode || 1)
  const handleSignal = (signalName) => {
    signalCount += 1
    if (signalCount > 1) {
      force()
      return
    }
    requestedExitCode = SIGNAL_EXIT_CODES[signalName] || 1
    target.exitCode = requestedExitCode
    diagnostics.write(`Received ${signalName}; cancelling the active turn...\n`)
    const reason = Object.assign(new Error(`received ${signalName}`), {
      code: 'CLI_INTERRUPTED',
      signal: signalName,
      exitCode: requestedExitCode,
    })
    controller.abort(reason)
    timer = setTimeout(force, timeoutMs)
    timer.unref?.()
  }

  for (const signalName of Object.keys(SIGNAL_EXIT_CODES)) {
    const handler = () => handleSignal(signalName)
    handlers.set(signalName, handler)
    target.on(signalName, handler)
  }

  return Object.freeze({
    signal: controller.signal,
    get exitCode() { return requestedExitCode },
    dispose() {
      if (disposed) return
      disposed = true
      if (timer) clearTimeout(timer)
      for (const [signalName, handler] of handlers) target.removeListener(signalName, handler)
    },
  })
}

export async function main(argv = process.argv.slice(2)) {
  const invocation = parseCliRuntimeArgs(argv)
  argv = invocation.argv
  let help
  try {
    help = resolveCommandHelp(argv, { parseRunArgs })
  } catch (error) {
    if (argv[0] !== 'run') throw error
    // A rejected run help request keeps run's existing JSONL/text error
    // contract, without installing signal handlers or touching stdin/runtime.
    const output = formatRunError(error, { format: requestedRunOutputFormat(argv.slice(1)) })
    if (output.stdout) process.stdout.write(output.stdout)
    if (output.stderr) process.stderr.write(output.stderr)
    return Number.isInteger(error?.exitCode) ? error.exitCode : 1
  }
  if (help !== null) {
    process.stdout.write(help)
    return 0
  }
  if (argv[0] === '--version' || argv[0] === '-V') {
    parseCommandFlags(argv.slice(1), { command: 'version' })
    process.stdout.write(`${CLI_VERSION}\n`)
    return 0
  }

  const [cmd, sub, ...rest] = argv
  // Capture launcher authority before startup can apply project/runtime layers.
  const launcherEnv = Object.freeze({ ...process.env })
  const runtime = resolveCliRuntimeSelection({ runtimeDir: invocation.runtimeDir, env: launcherEnv })
  if (invocation.runtimeDir !== null && ['login', 'verify', 'session', 'model', 'agent', 'skill', 'status'].includes(cmd)) {
    throw new CliUsageError('CLI_RUNTIME_DIR_LOCAL_ONLY', '--runtime-dir selects local commands; HTTP commands use GUGO_SERVER_URL')
  }

  if (cmd === 'config') return cmdConfig(argv.slice(1), { runtime, env: launcherEnv })

  if (cmd === 'login') {
    const flags = parseCommandFlags(argv.slice(1), SERVER_COMMAND_OPTIONS.login)
    if (!flags.email) throw new CliUsageError('CLI_OPTION_VALUE_REQUIRED', '--email is required')
    await cmdLogin(flags)
    return 0
  }
  if (cmd === 'verify') {
    const flags = parseCommandFlags(argv.slice(1), SERVER_COMMAND_OPTIONS.verify)
    if (!flags.email || !flags.code) {
      throw new CliUsageError('CLI_OPTION_VALUE_REQUIRED', '--email and --code are required')
    }
    await cmdVerify(flags)
    return 0
  }
  if (cmd === 'chat' || cmd === 'i') {
    const options = parseRunArgs(argv.slice(1), { command: 'chat' })
    return await cmdChat(options, { runtimeCwd: runtime.cwd, env: launcherEnv })
  }
  if (cmd === 'run') {
    const shutdown = createRunShutdownController()
    try {
      const exitCode = await cmdRun(argv.slice(1), { signal: shutdown.signal, runtimeCwd: runtime.cwd, env: launcherEnv })
      return shutdown.exitCode ?? exitCode
    } finally {
      shutdown.dispose()
    }
  }
  if (cmd === 'session' && sub === 'list') {
    const flags = parseCommandFlags(rest, SERVER_COMMAND_OPTIONS['session list'])
    await cmdSessionList(flags)
    return 0
  }
  if (cmd === 'session' && sub === 'search') {
    const flags = parseCommandFlags(rest, SERVER_COMMAND_OPTIONS['session search'])
    await cmdSessionSearch(flags)
    return 0
  }
  if (cmd === 'session' && sub === 'show') {
    const { sessionId, flags } = sessionShowArgs(rest)
    await cmdSessionShow(sessionId, flags)
    return 0
  }
  if (cmd === 'model' && sub === 'list') {
    const flags = parseCommandFlags(rest, SERVER_COMMAND_OPTIONS['model list'])
    await cmdModelList(flags)
    return 0
  }
  if (cmd === 'agent' && sub === 'list') {
    parseCommandFlags(rest, SERVER_COMMAND_OPTIONS['agent list'])
    await cmdAgentList()
    return 0
  }
  if (cmd === 'skill' && sub === 'list') {
    parseCommandFlags(rest, SERVER_COMMAND_OPTIONS['skill list'])
    await cmdSkillList()
    return 0
  }
  if (cmd === 'status') {
    parseCommandFlags(argv.slice(1), SERVER_COMMAND_OPTIONS.status)
    return cmdStatus()
  }
  if (cmd === 'doctor') {
    const options = parseDoctorArgs(argv.slice(1))
    if (!options.headless) {
      if (invocation.runtimeDir !== null) throw new CliUsageError('CLI_RUNTIME_DIR_LOCAL_ONLY', 'doctor requires --headless with --runtime-dir')
      return cmdDoctor()
    }
    return cmdDoctorHeadless({ ...options, runtimeCwd: runtime.cwd, env: launcherEnv })
  }

  if (cmd === 'trace') {
    return cmdTrace(argv.slice(1), { cwd: runtime.cwd, env: launcherEnv })
  }
  if (cmd === 'goal') {
    return cmdGoal(argv.slice(1), { cwd: runtime.cwd, inputCwd: process.cwd(), env: launcherEnv })
  }
  if (cmd === 'memory') {
    return cmdMemory(argv.slice(1), { cwd: runtime.cwd, env: launcherEnv })
  }
  if (cmd === 'usage') {
    return cmdUsage(argv.slice(1), { cwd: runtime.cwd, env: launcherEnv })
  }

  throw new CliUsageError('CLI_COMMAND_UNKNOWN', `Unknown command: ${argv.join(' ')}`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Reserve stdout for command output, including the run JSONL stream.
  withLogContext({ [LOG_TO_STDERR]: true }, () => main())
    .then((exitCode) => {
      process.exitCode = Number.isInteger(exitCode) ? exitCode : 0
    })
    .catch((error) => {
      const output = formatRunError(error, { format: 'text' })
      process.stderr.write(output.stderr)
      process.exitCode = Number.isInteger(error?.exitCode) ? error.exitCode : 1
    })
}
