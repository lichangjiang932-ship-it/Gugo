# DSH compatibility: v0.2.2-rc.5 tool ABI pilot

Gugo remains the agent host. The DSH public catalog is discovery data, not an
installer or a source of executable capabilities. The first compatibility slice
targets a single, reviewed, in-repository **documentation example**, not a
marketplace package.

## Versioned contract

- Upstream: [DeepSeek Harness tool tutorial](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/docs/user/develop/basic/tool.md),
  release tag `dsh-v0.2.2-rc.5`, commit
  `9c2670d3bce5275e0d1610272958121af87787bb`.
- The tutorial's `greet` tool registers through the limited tools service. Its
  parameter and result semantics stay separate from the host's model-facing
  name, `dsh_demo_greet`. No arbitrary remote scripts, package resolution,
  Cordis bundle patching, credentials, filesystem or network access are included.
- Native Settings > Plugins shows the reviewed fixture separately from the
  marketplace. Compatibility states mean: discovery only; statically
  recognized exact version; verified tool contract; verified full integration.
  A catalog name/version and package metadata are not trust or permission grants.
  The fixture cannot attest compatibility of any published npm package.
- The native [manifest inspection](DSH_MANIFEST_INSPECTION.md) accepts only a
  user-submitted package.json as bounded local data. It describes the declared
  bundle/profile/client roles and reports unknown tool/service requirements;
  it never installs, imports or verifies third-party packages.
- The fixture is explicitly enabled for the authenticated local owner in the
  current server process, and disabled by default after restart. The owner's
  scoped dynamic tool uses Gugo's real model/tool dispatch and approval
  machinery. Unload removes the exact registration; obsolete advertised tool
  identities cannot silently call replacement registrations.
- A rejected/unsupported plugin must stay unavailable. Nothing may replace a
  built-in, connector, MCP or browser tool; an approved registration is not
  global permission.

## Path to broader compatibility

The [DSH architecture](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/docs/architecture.md)
allows dependency injection and core service replacement. That is a stronger
contract than one-tool registration. A safe future compatibility layer needs:

1. A versioned profile registry with immutable package provenance (digest,
   source, ABI version), validated declarations, explicit compatibility reports
   and per-version capability grants.
2. An authenticated, typed host broker for tools, scoped session/workspace
   access, event streams, cancellation, approvals and credential references.
   Continue to use Gugo's canonical TurnEngine and persisted session/approval
   ports instead of launching a second independent agent engine.
3. Enforceable isolation for untrusted plugin code and dependency install.
   A worker, child process or Node.js permission flag alone is not an untrusted
   code sandbox; see [Node.js permissions](https://nodejs.org/api/permissions.html).
   Do not load third-party package code in Gugo's privileged host.
4. Native Gugo UI projection with vetted fields and explicit actions, rather
   than importing arbitrary DSH renderer HTML or client code.
5. Conformance tests against exact pinned versions: setup/unload, tool schema
   and output, privilege/scope, cancellation, restart recovery and real agent
   dispatch. IM integrations also need provider-specific end-to-end tests with
   authorized accounts.

The pinned dsh-im host is a later integration target, not proof of support for
all Cordis services. Its session/gateway/credential/event interfaces require
scoped host implementations; the existing native Feishu transport adaptation
is not a claim that the original dsh-im bundle runs in Gugo.

## Verified scope (2026-12-27)

- The original version-pinned official text tool, bounded JSON and result
  projection passed the ABI tests. A real Gugo TurnEngine with a synthetic model
  advertised the scoped tool, required a persisted approval even in bypass
  mode, executed it, and returned the greeting and committed execution receipt.
  Edited approval inputs were checked; expired, canceled, cross-owner, stale
  registration and replay attempts failed closed. This is not a live model
  provider benchmark.
- A serial regression of 27 test files passed 532/532, with no skips or
  failures. The separate tool selection suite passed 50/50; the native plugin
  settings frontend regression passed 8/8. Real Edge preview passed 10/10
  with an isolated synthetic API, not a real DSH installation. Final frontend
  index SHA-256: F44A019385BB88DC388071AEE2BB8CADAB727C26639161393EDF325E61812A93.
- The static manifest inspector was exercised against the pinned dsh-im 5.16.1
  manifest. It recognizes the bundle and Web Client declarations while
  conservatively reporting the non-standard compatibility extension as
  unsupported. It does not infer Cordis tools or services from metadata.
- The existing offline Agent evaluation passed 82/82. Function complexity,
  dependency boundaries, code debt, i18n and type checks passed.
