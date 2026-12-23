// @ts-check
export const TOOL_DISPATCH_CAPABILITY_VERSION = 2

// Keep the contract independent of concrete adapters so the kernel can check
// a caller-supplied table before invoking a model or starting a side effect.
export const HOST_TOOL_DISPATCH_FUNCTIONS = Object.freeze(/** @type {const} */ ([
  'createPreviewVerification',
  'dispatchBatchFileTool',
  'dispatchCodingAgentTool',
  'dispatchFsShellTool',
  'dispatchGitHistoryTool',
  'dispatchGitTool',
  'dispatchImageTool',
  'dispatchMediaTool',
  'dispatchPdfTool',
  'finalizePreMutationSnapshot',
  'getDefaultOutputDirectory',
  'getProjectDirectory',
  'getScopedJobProjectDirectory',
  'isGitHistoryTool',
  'observeExistingEditPath',
  'recordPreMutationSnapshot',
  'artifactReplacementError',
  'cleanupGeneratedArtifactBatch',
  'createDocx',
  'createHtmlArtifact',
  'createImageArtifact',
  'createPdf',
  'createPptx',
  'createXlsx',
  'docxParagraphsFromArtifactArgs',
  'generateImage',
  'isUnsentImageGenerationError',
  'listTurnArtifacts',
  'pdfBlocksFromArtifactArgs',
  'persistLocalToolArtifactsAsync',
  'pptxSlidesFromArtifactArgs',
  'publishGeneratedArtifact',
  'publishGeneratedArtifactBatch',
  'publishedArtifactResult',
  'readDeliveryInput',
  'resolveHtmlArtifactArgs',
  'resolveOfficeArtifactArgs',
  'xlsxSheetsFromArtifactArgs',
  'prepareRuntimeSkillActivation',
  'fetchAndExtract',
  'callMcpTool',
  'dispatchHooks',
  'executeConnectorTool',
  'executeBrowserTool',
  'executePreviewTool',
  'checkpointToolReceipts',
  'executeSubagentBatch',
  'getTurnArtifactById',
  'startBackgroundProcess',
  'listBackgroundProcesses',
  'killBackgroundProcess',
  'publishTurnActivity',
  'readArtifactSourcePage',
  'rewindFromToolCall',
  'isWebSearchReady',
  'searchWeb',
  'dispatchRunCodeTool',
  'dispatchCodexAppServerTool',
  'inspectVisualArtifact',
  'dispatchAgenticTool',
  'dispatchApplyPatchTool',
  'dispatchCodeSearchTool',
  'dispatchMemoryTool',
  'dispatchExperienceTool',
  'dispatchGoalTool',
  'dispatchSkillResourceTool',
  'dispatchLspTool',
]))

/** @typedef {typeof HOST_TOOL_DISPATCH_FUNCTIONS[number]} DispatchName */

/** @param {string} name @param {unknown} value */
export function isDispatchCapability(name, value) {
  return typeof value === 'function' || (name === 'publishTurnActivity' && value === false)
}

/** @typedef {Partial<Record<DispatchName, unknown>> & {contractVersion?: unknown}} ToolDispatch */

/** @param {ToolDispatch | null | undefined} dispatch */
export function assertBuiltinToolDispatch(dispatch) {
  // Legacy tables must satisfy the same capability checks as current hosts.
  const version = dispatch?.contractVersion
  if (version !== undefined && version !== 1 && version !== TOOL_DISPATCH_CAPABILITY_VERSION) {
    throw Object.assign(new TypeError('Unsupported host tool dispatch contract version'), {
      code: 'LOOP_HOST_BINDING_UNAVAILABLE', binding: 'toolDispatch.contractVersion', retryable: false,
    })
  }
  for (const name of HOST_TOOL_DISPATCH_FUNCTIONS) {
    if (!isDispatchCapability(name, dispatch?.[name])) {
      const binding = 'toolDispatch.' + name
      throw Object.assign(new TypeError('The built-in tool loop requires a host-injected ' + binding + ' capability'), {
        code: 'LOOP_HOST_BINDING_UNAVAILABLE', binding, retryable: false,
      })
    }
  }
}
