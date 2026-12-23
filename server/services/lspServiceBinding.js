// @ts-check
/** @typedef {ReturnType<typeof import('./lspService.js').createLspService>} LspService */
/** @type {LspService | null} */
let activeService = null

/** @param {LspService | null} service */
export function setLspService(service) {
  activeService = service
}

export function getLspService() {
  return activeService
}

/** @param {string} [filePath] */
export function hasConfiguredLspProvider(filePath = undefined) {
  if (!activeService) return false
  return filePath === undefined ? true : activeService.hasProviderForFile(filePath)
}
