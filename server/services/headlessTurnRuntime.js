import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { bootstrapAuth, resolveAuthMode } from '../adapters/authAccount.js'
import { getTurnEngine } from './turnEngineHost.js'
import { decideApproval } from './approvalStore.js'
import { getApprovalMode } from './approvalSettingsStore.js'
import { releaseApproval } from './approvalGate.js'
import { turnEventForClient } from './turnEventStore.js'
import { HOST_PROJECT_TESTS_MODE, TURN_TOOL_ALLOWLIST_LIMIT, validTurnToolAllowlist } from '../../shared/turnToolAllowlist.js'
import { canonicalEditExistingPaths, isExistingFileEditScope, validEditExistingPaths } from '../../shared/existingFileEditScope.js'
import { isHostVerificationToolScope } from '../utils/hostVerificationHandoff.js'
import { resolveHeadlessApprovalDecision } from './headlessApprovalChannel.js'
import { createHeadlessTurnInteractions } from './headlessTurnInteractions.js'
import { startHeadlessWithAttachments } from './headlessAttachmentStart.js'
import { resultForLastEvent, waitForHeadlessTurn } from './headlessTurnCompletion.js'
import { HeadlessTurnError } from './headlessTurnError.js'

export { HeadlessTurnError }

const PERMISSION_MODES = new Set(['normal', 'acceptEdits', 'plan', 'bypass'])

function normalizeHeadlessToolsConfig({ allowedTools, hostProjectTests, editExistingPaths, resumeTurnId, workspaceExplicit }) {
  if (editExistingPaths !== undefined) {
    if (resumeTurnId) throw new HeadlessTurnError('CLI_RESUME_EDIT_PATHS_CONFLICT', 'editExistingPaths cannot override a resumed turn', 2)
    if (!validEditExistingPaths(editExistingPaths)) {
      throw new HeadlessTurnError('CLI_EDIT_PATHS_INVALID', 'editExistingPaths must be a bounded list of portable workspace-relative paths', 2)
    }
    if (workspaceExplicit !== true || !isExistingFileEditScope(allowedTools, editExistingPaths)) {
      throw new HeadlessTurnError('CLI_EDIT_PATH_SCOPE_INVALID', 'editExistingPaths requires an explicit workspace and file inspection/edit_file scope', 2)
    }
  }
  if (hostProjectTests !== undefined && typeof hostProjectTests !== 'boolean') {
    throw new HeadlessTurnError('CLI_HOST_PROJECT_TESTS_INVALID', 'hostProjectTests must be a boolean', 2)
  }
  if (resumeTurnId && hostProjectTests !== undefined) {
    throw new HeadlessTurnError('CLI_RESUME_HOST_PROJECT_TESTS_CONFLICT', 'hostProjectTests cannot be combined with resume', 2)
  }
  if (resumeTurnId && allowedTools !== undefined) {
    throw new HeadlessTurnError(
      'CLI_RESUME_ALLOW_TOOLS_CONFLICT',
      'allowedTools cannot be combined with resume; the persisted turn tool allowlist is restored',
      2,
    )
  }
  if (allowedTools !== undefined && (!validTurnToolAllowlist(allowedTools) || !allowedTools.length || allowedTools.includes(undefined))) {
    throw new HeadlessTurnError(
      'CLI_ALLOW_TOOLS_INVALID',
      `allowedTools requires 1–${TURN_TOOL_ALLOWLIST_LIMIT} tool names matching [A-Za-z0-9_-]{1,128}`,
      2,
    )
  }
  if (hostProjectTests && !isHostVerificationToolScope(allowedTools)) {
    throw new HeadlessTurnError('CLI_HOST_PROJECT_TESTS_SCOPE_INVALID',
      'hostProjectTests requires allowedTools restricted to the file phase, including read_file and a file editor', 2)
  }
  if (allowedTools === undefined) return undefined
  return {
    allowed: [...new Set(allowedTools)],
    ...(editExistingPaths === undefined ? {} : { editExistingPaths: canonicalEditExistingPaths(editExistingPaths) }),
    ...(hostProjectTests ? { hostVerificationHandoff: HOST_PROJECT_TESTS_MODE } : {}),
  }
}

function normalizeMode(value) {
  const mode = String(value || 'normal').trim()
  if (!PERMISSION_MODES.has(mode)) {
    throw new HeadlessTurnError(
      'CLI_MODE_INVALID',
      'mode must be one of normal, acceptEdits, plan, bypass',
      2,
    )
  }
  return mode
}

function configureWorkspace(rawCwd, env = process.env, { explicit = false } = {}) {
  const cwd = path.resolve(String(rawCwd || process.cwd()))
  let stat
  try {
    stat = fs.statSync(cwd)
  } catch {
    throw new HeadlessTurnError('CLI_CWD_NOT_FOUND', `cwd does not exist: ${cwd}`, 2)
  }
  if (!stat.isDirectory()) {
    throw new HeadlessTurnError('CLI_CWD_NOT_DIRECTORY', `cwd is not a directory: ${cwd}`, 2)
  }

  // A CLI invocation is an explicit, process-scoped workspace selection. It
  // must not persist a broader grant, but read tools need a trusted root in the
  // same way the local server does after workspace onboarding.
  const workspaceEnv = {
    WORKSPACE_ROOT: cwd,
    WORKSPACE_FS_ENABLED: env.WORKSPACE_FS_ENABLED ?? '1',
    WORKSPACE_SHARED_TRUSTED: '1',
    // An explicit --cwd also decides the turn's project directory (and thus
    // which project instructions apply), instead of letting a configured
    // default output directory take over the workspace role.
    GUGO_CLI_WORKSPACE_ROOT: explicit ? cwd : '',
  }
  Object.assign(env, workspaceEnv)
  if (env !== process.env) Object.assign(process.env, workspaceEnv)
  return cwd
}

function requireFunction(target, name, label) {
  if (typeof target?.[name] !== 'function') {
    throw new HeadlessTurnError(
      'TURN_PERSISTENCE_ADAPTER_INVALID',
      `${label}.${name} must be a function`,
    )
  }
  return target[name].bind(target)
}

function invalidResumeLookupResult(message) {
  return new HeadlessTurnError('TURN_PERSISTENCE_ADAPTER_INVALID', message)
}

function ownResumeLookupValue(result, key) {
  let descriptor
  try {
    descriptor = Object.getOwnPropertyDescriptor(result, key)
  } catch {
    descriptor = null
  }
  if (!descriptor || !Object.hasOwn(descriptor, 'value')) {
    throw invalidResumeLookupResult(
      `turn persistence adapter resolveTurnSession result must declare own data property ${key}`,
    )
  }
  return descriptor.value
}

async function resolveResumeSessionId({ persistenceAdapter, userId, turnId }) {
  const eventLog = persistenceAdapter?.eventLog
  const resolveTurnSession = eventLog?.resolveTurnSession
  if (typeof resolveTurnSession !== 'function') {
    throw new HeadlessTurnError(
      'TURN_SESSION_LOOKUP_UNSUPPORTED',
      `persistence adapter ${persistenceAdapter?.id || 'unknown'} cannot resolve a turn id; pass --session-id`,
      2,
    )
  }

  const result = await resolveTurnSession.call(eventLog, { userId, turnId })
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw invalidResumeLookupResult(
      'turn persistence adapter resolveTurnSession must return an object',
    )
  }
  const status = ownResumeLookupValue(result, 'status')
  if (status === 'not_found') {
    throw new HeadlessTurnError('TURN_NOT_FOUND', `turn not found: ${turnId}`)
  }
  if (status === 'ambiguous') {
    throw new HeadlessTurnError(
      'TURN_SESSION_AMBIGUOUS',
      `turn id exists in multiple sessions; pass --session-id: ${turnId}`,
      2,
    )
  }
  if (status !== 'found') {
    throw invalidResumeLookupResult(
      'turn persistence adapter resolveTurnSession returned an unsupported status',
    )
  }
  const sessionId = ownResumeLookupValue(result, 'sessionId')
  const normalizedSessionId = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!normalizedSessionId) {
    throw invalidResumeLookupResult(
      'turn persistence adapter resolveTurnSession found result requires a non-empty sessionId',
    )
  }
  return normalizedSessionId
}

/**
 * Run or recover one durable TurnEngine turn without an HTTP server/browser.
 * Dependencies are injectable for CLI contract tests; production defaults are
 * the active host persistence adapter and shared TurnEngine singleton.
 */
function normalizeHeadlessTurnInput(input = {}) {
  const options = {
    prompt: '', model: null, modelProviderId: null, mode: null,
    cwd: process.cwd(), workspaceCwd: null, sessionId: null, resumeTurnId: null,
    token: '', interactive: false, onEvent: () => {}, onApproval: null,
    onDirectoryRequest: null, onSideEffectRecovery: null,
    onToken: () => {}, onDiagnostic: () => {}, signal: null, env: process.env,
    ...input,
  }
  const { signal, model, modelProviderId, mode, resumeTurnId } = options
  if (options.attachmentRequests !== undefined && (!Array.isArray(options.attachmentRequests)
    || options.attachmentRequests.length > 8 || options.attachmentRequests.some((request) => (
      !request || typeof request.path !== 'string' || !request.path.trim() || !['auto', 'image'].includes(request.kind || 'auto')
    )))) throw new HeadlessTurnError('CLI_ATTACHMENT_INVALID', 'attachments require at most eight explicit file requests', 2)
  if (resumeTurnId && options.attachmentRequests?.length) {
    throw new HeadlessTurnError('CLI_RESUME_ATTACHMENT_CONFLICT', 'attachments cannot be combined with resume', 2)
  }
  if (signal !== null && signal !== undefined && (
    typeof signal?.aborted !== 'boolean'
    || typeof signal?.addEventListener !== 'function'
    || typeof signal?.removeEventListener !== 'function'
  )) {
    throw new HeadlessTurnError('CLI_SIGNAL_INVALID', 'signal must be an AbortSignal', 2)
  }
  const normalizedModel = model == null ? null : String(model).trim()
  const normalizedModelProviderId = modelProviderId == null ? null : String(modelProviderId).trim()
  if (model != null && !normalizedModel) {
    throw new HeadlessTurnError('CLI_OPTION_VALUE_REQUIRED', 'model requires a value', 2)
  }
  if (modelProviderId != null && !normalizedModelProviderId) {
    throw new HeadlessTurnError('CLI_OPTION_VALUE_REQUIRED', 'model Provider requires a value', 2)
  }
  const hasExplicitPermissionMode = mode !== null
    && mode !== undefined
    && String(mode).trim() !== ''
  if (resumeTurnId && hasExplicitPermissionMode) {
    throw new HeadlessTurnError(
      'CLI_RESUME_MODE_CONFLICT',
      'mode cannot be combined with resume; the persisted turn permission mode is restored',
      2,
    )
  }
  if (resumeTurnId && normalizedModelProviderId) {
    throw new HeadlessTurnError(
      'CLI_RESUME_PROVIDER_CONFLICT',
      'model Provider cannot be combined with resume; the persisted model Provider is restored',
      2,
    )
  }
  if (resumeTurnId && normalizedModel) {
    throw new HeadlessTurnError(
      'CLI_RESUME_MODEL_CONFLICT',
      'model cannot be combined with resume; the persisted model is restored',
      2,
    )
  }
  return {
    ...options,
    normalizedModel,
    normalizedModelProviderId,
    toolsConfig: normalizeHeadlessToolsConfig(options),
    permissionMode: resumeTurnId ? null : normalizeMode(mode),
  }
}

async function prepareHeadlessTurn(input, dependencies) {
  const executionEnv = Object.isExtensible(input.env) ? input.env : { ...input.env }
  const configure = dependencies.configureWorkspace || configureWorkspace
  const workspace = configure(input.workspaceCwd || input.cwd, executionEnv, {
    explicit: input.workspaceExplicit === true,
  })
  const authenticate = dependencies.bootstrapAuth || bootstrapAuth
  const auth = await authenticate({ token: input.token, env: executionEnv })
  if (!auth?.authenticated || !auth?.user?.id) {
    throw new HeadlessTurnError(
      'AUTH_REQUIRED',
      'authentication required; run gugo login and gugo verify first',
      2,
    )
  }
  if (auth.token && auth.token !== input.token) await input.onToken(auth.token)
  const userId = auth.user.id
  if (!input.resumeTurnId && input.modeExplicit === false) {
    const savedMode = await (dependencies.readApprovalMode || getApprovalMode)({ userId })
    if (!PERMISSION_MODES.has(savedMode)) {
      throw new HeadlessTurnError('CLI_PERMISSION_MODE_UNAVAILABLE', 'the saved account permission mode is unavailable')
    }
    // Default CLI behavior stays normal; an already saved read-only restriction
    // must still apply. Broader account settings require an explicit CLI choice.
    input = { ...input, permissionMode: savedMode === 'plan' ? 'plan' : 'normal' }
    if (savedMode === 'plan') {
      await input.onDiagnostic('[permissions] using saved plan mode; choose --mode explicitly for a different per-turn mode.')
    }
  }
  const authMode = auth.mode || resolveAuthMode(executionEnv)
  const turnId = String(input.resumeTurnId || dependencies.idFactory?.() || randomUUID())
  const engine = dependencies.engine || await (dependencies.getEngine || getTurnEngine)()
  const startTurn = requireFunction(engine, 'startTurn', 'headless TurnEngine')
  const recoverTurn = requireFunction(engine, 'recoverTurn', 'headless TurnEngine')
  const resumeTurn = typeof engine?.resumeTurn === 'function' ? engine.resumeTurn.bind(engine) : null
  const waitForTurn = requireFunction(engine, 'waitForTurn', 'headless TurnEngine')
  const cancelTurn = input.signal
    ? requireFunction(engine, 'cancelTurn', 'headless TurnEngine')
    : null
  const listEvents = dependencies.listEvents
    ? requireFunction(dependencies, 'listEvents', 'headless dependencies')
    : requireFunction(engine, 'listEvents', 'headless TurnEngine')
  const persistenceAdapter = dependencies.persistenceAdapter
    || await (dependencies.getPersistenceAdapter || (async () => {
      const { getActiveTurnPersistenceAdapter } = await import('../core/turnPersistenceAdapter.js')
      return getActiveTurnPersistenceAdapter()
    }))()
  const resolvedSessionId = String(input.sessionId || (
    input.resumeTurnId
      ? await resolveResumeSessionId({ persistenceAdapter, userId, turnId })
      : dependencies.idFactory?.() || randomUUID()
  ))
  return {
    input,
    dependencies,
    executionEnv,
    workspace,
    authMode,
    scope: { userId, sessionId: resolvedSessionId, turnId },
    startTurn,
    recoverTurn,
    resumeTurn,
    waitForTurn,
    cancelTurn,
    listEvents,
    decide: dependencies.decideApproval || decideApproval,
    release: dependencies.releaseApproval || releaseApproval,
    subscribeEvents: dependencies.subscribeEvents || null,
    interactionPorts: dependencies.interactionPorts || null,
    wait: dependencies.wait || ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
  }
}

function createHeadlessEventController(runtime) {
  const { input, scope } = runtime
  const state = {
    closed: false,
    handledApprovalIds: new Set(),
    pendingApprovalTasks: new Set(),
    cursor: -1,
    lastEvent: null,
    turnReadyForCancellation: Boolean(input.resumeTurnId),
    cancellationRequested: false,
    cancellationStarted: false,
    cancellationError: null,
    cancellationTask: null,
  }
  const resolveApproval = async (event) => {
    const approvalId = String(event?.payload?.approvalId || '')
    if (!approvalId || state.handledApprovalIds.has(approvalId)) return
    state.handledApprovalIds.add(approvalId)
    const { decision, decidedBy } = await resolveHeadlessApprovalDecision({
      interactive: input.interactive,
      onApproval: input.onApproval,
      onDiagnostic: input.onDiagnostic,
      event,
      approvalId,
      userId: scope.userId,
    })
    if (state.closed) return
    try {
      await runtime.decide({
        userId: scope.userId,
        id: approvalId,
        decision,
        decidedBy,
      })
    } finally {
      await runtime.release(approvalId)
    }
  }
  const queueApproval = (event) => {
    const task = Promise.resolve()
      .then(() => resolveApproval(event))
      .catch((error) => input.onDiagnostic(`approval decision failed: ${error?.message || error}`))
      .finally(() => state.pendingApprovalTasks.delete(task))
    state.pendingApprovalTasks.add(task)
  }
  const deliver = (event) => {
    if (state.closed || !event || !Number.isInteger(event.sequence) || event.sequence <= state.cursor) return
    state.cursor = event.sequence
    state.lastEvent = event
    input.onEvent(turnEventForClient(event))
    if (event.type === 'approval.required') queueApproval(event)
  }
  const drainPersistedEvents = async () => {
    while (true) {
      const page = await runtime.listEvents({ ...scope, after: state.cursor, limit: 2_000 })
      if (!Array.isArray(page)) {
        throw new HeadlessTurnError(
          'TURN_PERSISTENCE_ADAPTER_INVALID',
          'headless TurnEngine.listEvents must resolve to an array',
        )
      }
      if (page.length === 0) break
      const before = state.cursor
      for (const event of page) deliver(event)
      if (state.cursor <= before || page.length < 2_000) break
    }
  }
  const requestCancellation = () => {
    state.cancellationRequested = true
    if (!state.turnReadyForCancellation || state.cancellationStarted || !runtime.cancelTurn) return
    state.cancellationStarted = true
    state.cancellationTask = Promise.resolve()
      .then(() => runtime.cancelTurn({ ...scope, authMode: runtime.authMode }))
      .catch((error) => {
        state.cancellationError = error
        input.onDiagnostic(`turn cancellation failed: ${error?.message || error}`)
      })
  }
  const throwCancellationError = () => {
    if (state.cancellationError) throw state.cancellationError
  }
  return {
    state,
    deliver,
    drainPersistedEvents,
    requestCancellation,
    throwCancellationError,
  }
}

async function startOrRecoverHeadlessTurn(runtime, controller, interactions) {
  const { input, scope } = runtime
  if (input.resumeTurnId) {
    await controller.drainPersistedEvents()
    await Promise.all([...controller.state.pendingApprovalTasks])
    // Existing pauses/unknown effects must be shown before retryRecovery can
    // clear their recovery state or schedule any continuation.
    if (interactions.canHandle(controller.state.lastEvent)) {
      return { terminal: false, paused: true, locallyActive: false }
    }
    if (runtime.resumeTurn) {
      const previousSequence = controller.state.lastEvent?.sequence
      const resumedTurn = await runtime.resumeTurn({
        ...scope, authMode: runtime.authMode, retryRecovery: true,
      })
      if (controller.state.lastEvent?.sequence === previousSequence
        && !['completed', 'failed', 'cancelled', 'paused', 'blocked'].includes(resumedTurn?.status)) {
        controller.state.lastEvent = null
      }
      return {
        turn: resumedTurn,
        terminal: ['completed', 'failed', 'cancelled'].includes(resumedTurn?.status),
        paused: resumedTurn?.status === 'paused',
        locallyActive: false,
      }
    }
    return runtime.recoverTurn({ ...scope, authMode: runtime.authMode })
  }
  const content = String(input.prompt || '').trim() || (input.attachmentRequests?.length ? '请分析附件内容。' : '')
  if (!content) throw new HeadlessTurnError('PROMPT_REQUIRED', 'prompt is required', 2)
  await startHeadlessWithAttachments(runtime, {
      ...scope,
      content,
      sessionWorkspaceMode: 'create-only',
      // Chat pins its execution cwd even without a user project selection.
      // Only an explicit selection becomes a new session's project metadata.
      ...((input.sessionWorkspaceExplicit ?? input.workspaceExplicit) === true ? {
        workspacePath: typeof runtime.workspace === 'string'
          ? runtime.workspace
          : runtime.workspace?.cwd || input.workspaceCwd || input.cwd,
      } : {}),
      modelName: input.normalizedModel,
      modelProviderId: input.normalizedModelProviderId,
      intentMode: input.permissionMode === 'plan' ? 'answer' : 'auto',
      approvalMode: input.permissionMode,
      authMode: runtime.authMode,
      ...(input.toolsConfig === undefined ? {} : { toolsConfig: input.toolsConfig }),
  })
  controller.state.turnReadyForCancellation = true
  if (controller.state.cancellationRequested) controller.requestCancellation()
  return null
}

async function executeHeadlessTurn(runtime) {
  const controller = createHeadlessEventController(runtime)
  const interactions = createHeadlessTurnInteractions({
    input: runtime.input, scope: runtime.scope, ports: runtime.interactionPorts, workspace: runtime.workspace,
  })
  let unsubscribe = () => {}
  let removeAbortListener = () => {}
  try {
    if (runtime.input.signal) {
      const onAbort = () => controller.requestCancellation()
      runtime.input.signal.addEventListener('abort', onAbort, { once: true })
      removeAbortListener = () => runtime.input.signal.removeEventListener('abort', onAbort)
      if (runtime.input.signal.aborted) onAbort()
    }
    if (runtime.subscribeEvents) {
      const subscribe = requireFunction(runtime.dependencies, 'subscribeEvents', 'headless dependencies')
      const subscribed = await subscribe(runtime.scope, controller.deliver)
      if (typeof subscribed !== 'function') {
        throw new HeadlessTurnError(
          'TURN_PERSISTENCE_ADAPTER_INVALID',
          'headless dependencies.subscribeEvents must resolve to an unsubscribe function',
        )
      }
      unsubscribe = subscribed
    }
    let recoveryOutcome = await startOrRecoverHeadlessTurn(runtime, controller, interactions)
    while (true) {
      const result = await waitForHeadlessTurn(runtime, controller, recoveryOutcome)
      if (!interactions.canHandle(result.lastEvent)) return result
      if (!runtime.resumeTurn) {
        throw new HeadlessTurnError('CLI_INTERACTIVE_RESUME_UNSUPPORTED', 'This runtime cannot continue the current turn interactively.')
      }
      // Finish the old execution handle and its recovery-state writes before
      // recording a user decision or resuming the exact same durable turn.
      await runtime.waitForTurn(runtime.scope)
      const resume = await interactions.prepareResume(result.lastEvent)
      if (!resume || runtime.input.signal?.aborted) {
        if (controller.state.cancellationTask) await controller.state.cancellationTask
        controller.throwCancellationError()
        await controller.drainPersistedEvents()
        return { ...resultForLastEvent({ ...runtime.scope, lastEvent: controller.state.lastEvent }), workspace: runtime.workspace }
      }
      controller.state.lastEvent = null
      const resumedTurn = await runtime.resumeTurn({ ...runtime.scope, authMode: runtime.authMode, ...resume })
      recoveryOutcome = {
        turn: resumedTurn, terminal: ['completed', 'failed', 'cancelled'].includes(resumedTurn?.status),
        paused: resumedTurn?.status === 'paused', locallyActive: false,
      }
      await controller.drainPersistedEvents()
    }
  } finally {
    removeAbortListener()
    try {
      if (controller.state.cancellationTask) {
        await controller.state.cancellationTask
        controller.throwCancellationError()
        await controller.drainPersistedEvents()
      }
    } finally {
      controller.state.closed = true
      await unsubscribe()
    }
  }
}

/** Run or recover one durable TurnEngine turn without an HTTP server/browser. */
export async function runHeadlessTurn(input = {}, dependencies = {}) {
  const normalizedInput = normalizeHeadlessTurnInput(input)
  const runtime = await prepareHeadlessTurn(normalizedInput, dependencies)
  return executeHeadlessTurn(runtime)
}
