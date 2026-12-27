const CLASSIFICATION_KEYS = Object.freeze({
  'recognized-declarations': 'dshManifestRecognized',
  unknown: 'dshManifestUnknown',
  unsupported: 'dshManifestUnsupported',
  invalid: 'dshManifestInvalid',
})

const REASON_KEYS = Object.freeze({
  DSH_MANIFEST_ADAPTATION_UNVERIFIED: 'dshManifestReasonUnverified',
  DSH_MANIFEST_ROLE_UNDECLARED: 'dshManifestReasonUndeclared',
  DSH_MANIFEST_UNKNOWN_DECLARATION: 'dshManifestReasonUnknownDeclaration',
  DSH_MANIFEST_VERSION_UNSUPPORTED: 'dshManifestReasonVersion',
  DSH_MANIFEST_ROLE_CONFLICT: 'dshManifestReasonRoleConflict',
  DSH_MANIFEST_EXPECTED_JSON_TEXT: 'dshManifestReasonJson',
  DSH_MANIFEST_JSON_INVALID: 'dshManifestReasonJson',
  DSH_MANIFEST_EXPECTED_OBJECT: 'dshManifestReasonObject',
  DSH_MANIFEST_TOO_LARGE: 'dshManifestTooLarge',
  DSH_MANIFEST_COMPLEXITY_LIMIT: 'dshManifestReasonComplexity',
  DSH_MANIFEST_UNSAFE_KEY: 'dshManifestReasonUnsafeKey',
  DSH_MANIFEST_DSH_INVALID: 'dshManifestReasonDsh',
  DSH_MANIFEST_IDENTITY_INVALID: 'dshManifestReasonIdentity',
  DSH_MANIFEST_ENGINES_INVALID: 'dshManifestReasonRange',
  DSH_MANIFEST_RANGE_INVALID: 'dshManifestReasonRange',
  DSH_MANIFEST_PEERS_INVALID: 'dshManifestReasonPeers',
  DSH_MANIFEST_BUNDLE_INVALID: 'dshManifestReasonBundle',
  DSH_MANIFEST_PATCH_INVALID: 'dshManifestReasonPatch',
  DSH_MANIFEST_PLATFORMS_INVALID: 'dshManifestReasonPlatform',
  DSH_MANIFEST_BOOLEAN_INVALID: 'dshManifestReasonBoolean',
  DSH_MANIFEST_CLIENT_INVALID: 'dshManifestReasonClient',
  DSH_MANIFEST_CLIENT_INJECT_INVALID: 'dshManifestReasonClientInject',
  DSH_MANIFEST_CLIENT_EXTERNAL_INVALID: 'dshManifestReasonClientExternal',
  DSH_MANIFEST_PROFILE_INVALID: 'dshManifestReasonProfile',
  DSH_MANIFEST_PROFILE_BUNDLES_INVALID: 'dshManifestReasonProfileBundles',
  DSH_MANIFEST_SCRIPTS_INVALID: 'dshManifestReasonScripts',
})

function Row({ label, value, t }) {
  if (value == null) return null
  const display = typeof value === 'boolean' ? t(value ? 'settings.dshManifestTrue' : 'settings.dshManifestFalse')
    : Array.isArray(value) ? (value.length ? value.join(' · ') : t('settings.dshManifestNoneDeclared')) : String(value)
  return <><dt className="break-words text-ink-fade">{t(`settings.${label}`)}</dt><dd className="break-all text-ink-soft">{display}</dd></>
}
function Declarations({ inspection, t }) {
  const { bundle, profile, client } = inspection
  if (!bundle && !profile && !client) return null
  return <div className="space-y-2">
    {bundle && <div className="rounded-control border border-ink/10 p-2">
      <h4 className="font-medium text-ink">Bundle · {t('settings.dshManifestNeedsAdaptation')}</h4>
      <dl className="mt-1 grid grid-cols-[minmax(0,35%)_minmax(0,1fr)] gap-x-2 gap-y-1">
        <Row label="dshManifestPatchPaths" value={bundle.declaredPatchPaths} t={t} />
        <Row label="dshManifestPlatforms" value={bundle.declaredPlatforms} t={t} />
        <Row label="dshManifestListed" value={bundle.listedByDefault} t={t} />
      </dl>
    </div>}
    {profile && <div className="rounded-control border border-ink/10 p-2">
      <h4 className="font-medium text-ink">Profile · {t('settings.dshManifestNeedsAdaptation')}</h4>
      <dl className="mt-1 grid grid-cols-[minmax(0,35%)_minmax(0,1fr)] gap-x-2 gap-y-1">
        <Row label="dshManifestBundleOrder" value={profile.declaredBundleOrder} t={t} />
      </dl>
    </div>}
    {client && <div className="rounded-control border border-ink/10 p-2">
      <h4 className="font-medium text-ink">Client · {t('settings.dshManifestNeedsUiAdaptation')}</h4>
      <dl className="mt-1 grid grid-cols-[minmax(0,35%)_minmax(0,1fr)] gap-x-2 gap-y-1">
        <Row label="dshManifestPlatform" value={client.platform} t={t} />
        <Row label="dshManifestClientEdges" value={client.informationalPackageDependencies} t={t} />
        <Row label="dshManifestModules" value={client.moduleRequests} t={t} />
        <Row label="dshManifestImmediate" value={client.immediately} t={t} />
      </dl>
    </div>}
  </div>
}

export function DshManifestInspectionResult({ inspection, t }) {
  const detailed = ['recognized-declarations', 'unknown'].includes(inspection.classification) || Boolean(inspection.bundle || inspection.client || inspection.profile)
  const reason = Object.hasOwn(REASON_KEYS, inspection.reason) ? REASON_KEYS[inspection.reason] : 'dshManifestReasonGeneric'
  return <div className="max-h-[32rem] space-y-2 overflow-y-auto rounded-control bg-paper-2/60 p-3 text-xs leading-5" data-testid="dsh-manifest-inspection-result" role="status">
    <div className="flex flex-wrap items-start justify-between gap-1">
      <h4 className={inspection.classification === 'invalid' ? 'font-medium text-danger' : 'font-medium text-ink'}>{t(`settings.${CLASSIFICATION_KEYS[inspection.classification]}`)}</h4>
      <span className="rounded-full border border-ink/10 bg-paper px-2 py-0.5 text-ink-soft">{t('settings.dshManifestNotApproved')}</span>
    </div>
    <p className="text-ink-soft">{t(`settings.${reason}`)}</p>
    <dl className="grid grid-cols-[minmax(0,35%)_minmax(0,1fr)] gap-x-2 gap-y-1">
      <Row label="dshManifestBasis" value={inspection.release} t={t} />
      {detailed && <>
        <Row label="dshManifestPackage" value={inspection.name} t={t} />
        <Row label="dshManifestVersionNumber" value={inspection.version} t={t} />
        <Row label="dshManifestDeclaredVersion" value={inspection.declaredManifestVersion} t={t} />
        <Row label="dshManifestDshRange" value={inspection.declaredDshRange} t={t} />
        <Row label="dshManifestPeers" value={inspection.dshPeerRequirements.map(item => `${item.name} ${item.range}`)} t={t} />
        <Row label="dshManifestLifecycleNames" value={inspection.installLifecycleScripts} t={t} />
      </>}
      <Row label="dshManifestTools" value={t('settings.dshManifestRequirementsUnknown')} t={t} />
      <Row label="dshManifestServices" value={t('settings.dshManifestRequirementsUnknown')} t={t} />
    </dl>
    {detailed && <Declarations inspection={inspection} t={t} />}
    <p className="text-ink-fade">{t('settings.dshManifestProofBoundary')}</p>
  </div>
}
