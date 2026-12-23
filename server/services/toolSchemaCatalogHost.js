import { createToolSchemaResolution } from './toolSchemaResolution.js'
import {
  BUILTIN_TOOL_SCHEMA_CATALOG,
  getToolMetadata,
  listBuiltinNames,
  listBuiltinSpecs,
} from '../utils/toolSchemaCatalog.js'
import { CODEX_MODELS_TOOL_NAME } from './codexAppServerToolSpecs.js'

const {
  listAllSpecs,
  resolveSpecsForMode,
} = createToolSchemaResolution({
  builtinCatalog: BUILTIN_TOOL_SCHEMA_CATALOG,
  codexModelsToolName: CODEX_MODELS_TOOL_NAME,
  getToolMetadata,
})

export {
  listAllSpecs,
  listBuiltinNames,
  listBuiltinSpecs,
  resolveSpecsForMode,
}
