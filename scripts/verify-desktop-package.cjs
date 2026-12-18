const fs = require('node:fs')
const path = require('node:path')
const { createHash } = require('node:crypto')
const { listPackage, extractFile, statFile } = require('@electron/asar')

const REQUIRED_DESKTOP_ASAR_FILES = Object.freeze([
  'desktop/fileActionSetup.js',
  'desktop/fileActions.js',
  'server/start.js',
  'server/adapters/builtinSqliteTurnPersistenceBootstrap.js',
  'server/adapters/sqliteTurnPersistenceAdapter.js',
  'server/core/turnPersistenceBootstrap.js',
  'server/core/durableAgentEventConsumerHostSupport.js',
  'server/adapters/browserFrameAutomation.js',
  'server/adapters/browserUploadAutomation.js',
  'server/services/desktopParentGuard.js',
  'server/services/desktopFileTargetService.js',
  'server/services/runtimeServerStartup.js',
  'server/services/subagentRoleModels.js',
  'server/utils/symbolImpactWorker.js',
  'server/adapters/modelShortStepStop.js',
  'server/services/pptxMarkdownCompatibility.js',
  'server/services/pptxMarkdownSource.js',
  'server/services/pptxMarkdownChart.js',
  'server/services/pptxArtifactContract.js',
  'server/services/pptxArtifactValidation.js',
  'server/utils/windowsProcessGateChild.js',
  'server/utils/windowsProcessGateRuntime.js',
  'server/utils/windowsTreeKillRuntime.js',
  'server/utils/windowsTreeKillWorkerSource.js',
  'server/utils/windowsTreeKillNativeSource.js',
  'server/utils/windowsTreeKillStartup.js',
  'server/utils/desktopFileProtocol.js',
  'shared/desktopFileReference.js',
  'shared/runtimeConfigRecoveryProtocol.js',
  'src/i18n/domains/skillsMarket.js',
  'src/lib/officeExport/documentExport.js',
  'src/lib/officeExport/officeCommon.js',
  'src/lib/officeExport/spreadsheetExport.js',
  'src/lib/presentationExport/presentationParseHelpers.js',
  'src/lib/presentationExport/presentationParser.js',
])

function normalizeAsarEntry(entry) {
  return String(entry || '').replaceAll('\\', '/').replace(/^\/+/, '')
}

// Resolve dependencies inside the archive only. A Node lookup from the
// checkout can accidentally succeed via unrelated developer node_modules.
function verifyRuntimePackages(archive, entries) {
  const queue = ['package.json']
  const visited = new Set()
  const missing = new Set()
  while (queue.length) {
    const file = queue.pop()
    if (visited.has(file)) continue
    visited.add(file)
    const manifest = JSON.parse(extractFile(archive, path.normalize(file)).toString('utf8'))
    for (const name of Object.keys(manifest.dependencies || {})) {
      if (Object.hasOwn(manifest.optionalDependencies || {}, name)) continue
      let dir = path.posix.dirname(file)
      let found = false
      while (true) {
        const candidate = path.posix.join(dir, 'node_modules', name, 'package.json')
        if (path.posix.basename(dir) !== 'node_modules' && entries.has(candidate)) {
          queue.push(candidate)
          found = true
          break
        }
        if (dir === '.') break
        dir = path.posix.dirname(dir)
      }
      if (!found) missing.add(name + ' (from ' + file + ')')
    }
  }
  if (missing.size) throw new Error('Desktop package missing dependencies: ' + [...missing].slice(0, 15).join(', '))
  return visited.size
}

function verifyDesktopAsar(asarPath) {
  const resolvedPath = path.resolve(String(asarPath || ''))
  if (!fs.existsSync(resolvedPath) || !fs.statSync(resolvedPath).isFile()) {
    throw new Error(`Desktop package verification failed: app.asar was not found at ${resolvedPath}`)
  }

  const packagedFiles = new Set(listPackage(resolvedPath).map(normalizeAsarEntry))
  const missingFiles = REQUIRED_DESKTOP_ASAR_FILES.filter((file) => !packagedFiles.has(file))
  if (missingFiles.length) {
    throw new Error(
      `Desktop package verification failed: app.asar is missing runtime files: ${missingFiles.join(', ')}`,
    )
  }

  // Entry names and a passing health endpoint are insufficient if the source
  // tree changed between computing ASAR offsets and writing the payload.
  for (const file of packagedFiles) {
    if (!/^(?:server|desktop|shared|dist|src)\//u.test(file)) continue
    const entry = path.normalize(file)
    const metadata = statFile(resolvedPath, entry)
    if (metadata.files) continue
    const digest = createHash('sha256').update(extractFile(resolvedPath, entry)).digest('hex')
    if (metadata.integrity?.algorithm !== 'SHA256' || digest !== metadata.integrity.hash) {
      throw new Error('Desktop package integrity check failed: ' + file)
    }
  }
  const packages = verifyRuntimePackages(resolvedPath, packagedFiles)
  console.log(`[desktop-package] verified ${REQUIRED_DESKTOP_ASAR_FILES.length} runtime files and ${packages} manifests in ${resolvedPath}`)
  return { asarPath: resolvedPath, checkedFiles: [...REQUIRED_DESKTOP_ASAR_FILES] }
}

function resolveAsarPath(input) {
  const candidate = path.resolve(String(input || ''))
  if (path.basename(candidate).toLowerCase() === 'app.asar') return candidate
  return path.join(candidate, 'resources', 'app.asar')
}

async function afterPack(context) {
  return verifyDesktopAsar(resolveAsarPath(context?.appOutDir))
}

if (require.main === module) {
  const target = process.argv[2] || path.join('release', 'win-unpacked', 'resources', 'app.asar')
  verifyDesktopAsar(resolveAsarPath(target))
}

module.exports = afterPack
module.exports.REQUIRED_DESKTOP_ASAR_FILES = REQUIRED_DESKTOP_ASAR_FILES
module.exports.normalizeAsarEntry = normalizeAsarEntry
module.exports.resolveAsarPath = resolveAsarPath
module.exports.verifyDesktopAsar = verifyDesktopAsar
