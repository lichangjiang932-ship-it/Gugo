# 当前工程状态：唯一入口

此页是当前状态的索引，不复制各契约全文。历史日期报告是当时的证据，不是新的行为规范。

## 权威位置

| 事实 | 单一权威 |
|---|---|
| 产品定位、安全与协作 | [AGENTS.md](../AGENTS.md) |
| 内核/宿主边界 | [KERNEL_BOUNDARY.md](KERNEL_BOUNDARY.md) |
| 开放债务与关闭标准 | [DEBT.md](DEBT.md) |
| 目标级契约、自定义验证与信任边界 | [TASK_ACCEPTANCE.md](TASK_ACCEPTANCE.md) |
| 工作树盘点、候选提交依赖与权限 | [WORKTREE_REVIEW.md](WORKTREE_REVIEW.md) |
| 类型检查的实际范围 | [tsconfig.protocol-pilot.json](../tsconfig.protocol-pilot.json)、[负向用例注册](../scripts/check-protocol-type-fixtures.mjs) |
| 实际可运行命令 | [package.json](../package.json) |

## 当前验收与发布

- [P1 运行时评测清单](P1_RUNTIME_EVALUATION.md)列出 Node 版本选择、离线反例和真实模型准入条件。[344cad8 的生产预览记录](review-evidence/production-preview-344cad8.json)保留 9 项浏览器检查的结果和构建摘要。
- 冻结回执 v3 在构建后执行[生产预览门禁](PRODUCTION_PREVIEW_GATE.md)，共 17 项。生成回执需要与 `.nvmrc` 一致的 Node 22 和相应的原生依赖。v2 回执可用 `npm run verify:receipt:check` 做历史核验。
- 本机 Windows 桌面为主要运行环境，网页用于开发。版本与启动脚本见 [package.json](../package.json)。
- 合并前检查以 [CI 工作流](../.github/workflows/ci.yml) 为准。发布前用 npm run verify:receipt 核对对应提交的冻结回执；回执提交之后或仅涉及非冻结文件（如 docs/）的提交用 npm run verify:receipt:source 核对当前冻结源码摘要，精确提交匹配仍用 npm run verify:receipt:current。
- 签名和 Windows 子进程网络隔离的适用范围及关闭条件见 [开放债务](DEBT.md)。
- [历史验收、工作树记录与报告导航](STATE_HISTORY.md)
