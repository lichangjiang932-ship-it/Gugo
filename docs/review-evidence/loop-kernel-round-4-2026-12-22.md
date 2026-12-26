# Loop kernel round 4 · 工作树验证记录

2026-12-22，Windows，Node v22.20.0。分支 `fix/loop-kernel-round-4`，基点 `3bfd8bbdd8e77db0638334e684726d7171b70a99`。验证范围包含暂存与未暂存修改。

## 源码比对

按 `scripts/verify-frozen-release.mjs` 的 `computeFrozenSourceScope` 计算。2026-12-22T14:29:05.273Z 和 2026-12-22T14:36:47.074Z 两次扫描均覆盖 3919 个文件，聚合 SHA-256 一致。

```text
9305d59603d487e0041abaebf960cc16a46609466ed6d550ae9cce3056ac4bf5
```

在仓库根目录使用 Node 22 复核当前摘要。

```powershell
node --input-type=module -e "import {computeFrozenSourceScope} from './scripts/verify-frozen-release.mjs'; const s=computeFrozenSourceScope(); console.log(s.fileCount,s.aggregateSha256)"
```

## 本地检查

| 命令 | 结果 |
| --- | --- |
| `npm run lint` | 通过，零警告 |
| `npm run audit:functions -- --check` | 复杂度违规 0，解析错误 0 |
| `npm run licenses` | 408 个生产依赖通过 |
| `npm run deps:check` | 清单一致。扫描 83 个 Loop 文件，直接、传递、未解析和过期记录均为 0 |
| `npm run typecheck` | 通过，拒绝全部 25 个无效调用样例 |
| `npm run debt:check` | 17/17 |
| `npm run i18n:keys` | 中英文各 4,009 个键，缺失 0 |
| `npm run i18n:check` | 23/23 |
| `npm run desktop:check` | 75/75 |
| `npm run benchmark:checkpoint` | 事务耗时比 1.04 倍，门槛 3.00 倍 |
| `npm run benchmark:search` | 合成历史搜索基准通过 |
| `npm run eval:docs` | 14/14。视觉检查 PDF、HTML 通过，脚本因 Office COM 可能复用用户会话跳过 PPTX |
| `npm run eval:offline` | 79/79，TEST_CONCURRENCY=1 |
| `npm run build -- --outDir <独立临时目录>` | 通过 |

## 定向回归

`scripts/run-tests.js` 运行 298 个测试文件，分六批通过 656、496、510、553、440、615 项，合计 3,270 项，失败、跳过、取消均为 0。以下 PowerShell 命令复现测试选择，包含 271 个相关调用方文件和 27 个补充文件。

```powershell
$loopTests = rg -l "(loop/|toolLoopRuntime|toolLoopHeuristics|jobTools|contextCompaction|sideEffectExecutionLedger|approvalGate|pptxRepairArguments|toolDispatchCapabilities).*\.js" tests -g "*.test.js"
$extraTests = @(
  'tests/agenticTools.test.js'
  'tests/artifactGen.test.js'
  'tests/artifactGenBoundary.test.js'
  'tests/bashGuard.test.js'
  'tests/dbStoreBoundary.test.js'
  'tests/desktopPackaging.test.js'
  'tests/fileSnapshotStore.test.js'
  'tests/fsShellTools.test.js'
  'tests/generatedArtifactDelivery.test.js'
  'tests/generatedArtifactFormatValidation.test.js'
  'tests/gitWorkbench.test.js'
  'tests/gitWorkbenchDiagnostics.test.js'
  'tests/htmlPreviewReferences.test.js'
  'tests/lspRuntime.test.js'
  'tests/modelRuntimeCatalogBoundary.test.js'
  'tests/outboundNetworkGuard.test.js'
  'tests/outboundNetworkPolicy.test.js'
  'tests/pluginManifestEnvelope.test.js'
  'tests/previewVerification.test.js'
  'tests/promptCacheStability.test.js'
  'tests/promptPrefixFingerprint.test.js'
  'tests/runtimeEnv.test.js'
  'tests/runtimePluginReleaseController.test.js'
  'tests/runtimePluginReleaseIdentity.test.js'
  'tests/sessionToolDisclosureStore.test.js'
  'tests/shellPolicy.test.js'
  'tests/webSearchService.test.js'
)
$selectedTests = @($loopTests + $extraTests) | ForEach-Object { $_.Replace('\', '/') }
[Array]::Sort($selectedTests, [StringComparer]::Ordinal)
node scripts/run-tests.js @selectedTests
```

## 适用范围

本记录覆盖当前工作树的 14 项本地检查及定向回归。正式发布回执要求已提交的干净工作树、Windows 单并发全量测试和全部 16 项门禁。本次未执行需要访问 npm 注册表的 `audit:prod` 和全量测试。源码摘要只覆盖脚本声明的范围，文档位于该范围之外。
