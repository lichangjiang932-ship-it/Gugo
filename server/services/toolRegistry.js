// Compatibility service entry point. The canonical schema catalog and its
// dynamic registry live in server/utils/toolSchemaCatalog.js so API discovery
// and execution validation cannot import different definitions. Host-only
// resolution (permission modes, auth, runtime capability checks) is composed
// in toolSchemaCatalogHost.js and forwarded here for existing host consumers.
export * from '../utils/toolSchemaCatalog.js'
export { handleToolSpecsRequest } from '../utils/toolSpecsRoutes.js'
export {
  listAllSpecs,
  resolveSpecsForMode,
} from './toolSchemaCatalogHost.js'
