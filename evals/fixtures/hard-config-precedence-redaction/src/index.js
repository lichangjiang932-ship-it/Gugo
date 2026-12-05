import { createDefaultConfig } from './defaults.js'
import { loadConfigFile } from './fileLoader.js'
import { parseEnvConfig } from './envParser.js'
import { parseCliConfig } from './cliParser.js'
import { redactConfig, formatConfigError } from './redactor.js'

export function mergeLayers(...layers) {
  // BUG 1: shallow Object.assign wipes nested sibling keys (e.g., db.poolSize when overriding db.host)
  return Object.assign({}, ...layers)
}

export function loadConfig({ filePath = null, env = {}, argv = [] } = {}) {
  const defaults = createDefaultConfig()
  const file = loadConfigFile(filePath)
  const envCfg = parseEnvConfig(env)
  const cliCfg = parseCliConfig(argv)
  // BUG 2: wrong precedence order (env overrides cli) and drops port 0 via || fallback
  const merged = mergeLayers(defaults, file, cliCfg, envCfg)
  if (merged.app) {
    merged.app.port = merged.app.port || 3000
  }
  return merged
}

export { createDefaultConfig, loadConfigFile, parseEnvConfig, parseCliConfig, redactConfig, formatConfigError }
