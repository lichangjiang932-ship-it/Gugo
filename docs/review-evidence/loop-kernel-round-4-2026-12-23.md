# Loop kernel round 4 · 暂存快照全量回归

## 验证范围

- 分支为 `fix/loop-kernel-round-4`，基点为 `3bfd8bbdd8e77db0638334e684726d7171b70a99`。
- 执行测试时的 Git 暂存树为 `1f417493e62b29393489549c2c2a93eede20b293`。这份记录在测试后写入，位于冻结源码范围之外。
- Windows，Node.js v22.20.0，每个 CI 分片使用 `TEST_CONCURRENCY=1`。
- 使用 `scripts/verify-frozen-release.mjs` 的 `computeFrozenSourceScope` 扫描 3921 个文件。2026-12-23T04:59:53.154Z 与 2026-12-23T05:18:27.549Z 的源码摘要一致。

```text
5f7df7f08557b35b3ca0562040e80739fd7225d91ab8f20034bd6f95e91421df
```

复核源码摘要时，在仓库根目录运行以下命令。

```powershell
node --input-type=module -e "import { computeFrozenSourceScope } from './scripts/verify-frozen-release.mjs'; const s = computeFrozenSourceScope(); console.log(s.fileCount, s.aggregateSha256)"
```

## 全量测试

四个分片并行运行。每个分片独立发现 1,364 个文件，并按仓库 CI 的轮询规则选择 341 个文件。

| 分片 | 文件 | 测试 | 通过 | 失败 | 取消 | 跳过 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 1/4 | 341 | 3089 | 3084 | 0 | 0 | 5 |
| 2/4 | 341 | 2998 | 2994 | 0 | 0 | 4 |
| 3/4 | 341 | 2737 | 2734 | 0 | 0 | 3 |
| 4/4 | 341 | 2898 | 2895 | 0 | 0 | 3 |
| 总计 | 1,364 | 11722 | 11707 | 0 | 0 | 15 |

复跑时，在仓库根目录打开四个 PowerShell 会话，各执行一个分片。下列示例运行第一个分片。

```powershell
$env:TEST_CONCURRENCY = '1'
npm.cmd test -- --ci-shard=1/4
```

## 其他本地检查

| 命令 | 结果 |
| --- | --- |
| `npm run lint` | 通过，零警告 |
| `npm run audit:functions -- --check` | 复杂度违规 0，解析错误 0 |
| `npm run licenses` | 408 个生产依赖通过 |
| `npm run deps:check` | 清单一致，83 个 Loop 文件的直接、传递、未解析和过期记录均为 0 |
| `npm run typecheck` | 通过，拒绝全部 25 个无效调用样例 |
| `npm run debt:check` | 17/17 |
| `npm run i18n:keys` | 中英文各 4,009 个键，缺失 0 |
| `npm run i18n:check` | 23/23 |
| `npm run desktop:check` | 75/75 |
| `npm run benchmark:checkpoint` | 事务耗时比 0.99 倍，门槛 3.00 倍 |
| `npm run benchmark:search` | 通过 |
| `npm run eval:docs` | 14/14。PDF 和 HTML 视觉检查通过，Office COM 可能复用用户会话，脚本跳过 PPTX 视觉检查 |
| `npm run eval:offline` | 79/79 |
| `npm run build -- --outDir <独立临时目录>` | 通过 |

## 首轮复现与修复

首轮发现 4 项失败。跨层导入超过已有上限，预览服务启动失败影响了两个测试，Web 发布依赖检查仍指向迁移前的前端模块。修复后独立运行 13 个文件、117 项测试通过，随后重新运行上表的四个分片。

暂存区包含未提交代码。正式回执需要干净的已提交工作树和完整门禁。此次验证未联网执行 `audit:prod`。默认 Git 空白检查在 `server/services/approvalGate.js` 报告 10 处原有 CRLF 行尾，`git -c core.whitespace=cr-at-eol diff --cached --check` 通过。
