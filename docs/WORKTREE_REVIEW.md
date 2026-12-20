# 工作树审查与分域落地

此文档维护当前分支的改动盘点与原子提交边界，状态入口见 [CURRENT_STATE.md](CURRENT_STATE.md)。它不是自动推送或发布授权。

## 本次评审基线

本轮从 main 的 2b0eb53（v0.11.78）开始，审计时有 178 项工作树改动。分批审查时先检查以下依赖。

- Dockerfile、安装脚本、钩子、选测器、推送测试和 CI 工作流一同审查。
- 事件协议、严格类型检查与四个新增反向夹具一同审查。规划指标的 CLI 评测依赖终态事件字段。
- Loop 模块合并与导入路径、构建指纹、类型夹具同步核对。CLI 的模型目录模拟服务与四套 CLI 回归一同保留。
- 界面、双语词典及前端测试独立审查。当前状态索引与历史归档一同保留。

CI 中的 npm run verify:receipt:check 校验历史回执完整性。要证明候选源码已经验收，需在候选提交上生成回执，再用 --strict-head 同时核对提交和工作树摘要。仅通过历史回执检查无法证明当前版本已跑完全仓测试。

## 历史基线与分域结构（2026-12-14，`main`）

基于 `4f14185`（v0.11.76），当前工作树整合了多轮前端交互收敛、Codex 续跑与任务连续性加固、仅暂停与实时引导改造、网页生成去卡死/质量升级，以及外部评审 P0/P1/P2 治理项。

### 原子本地提交分组

1. **Loop 内核、连续性、符号影响与仅暂停引导**：`server/services/loop/**`、`server/services/turn*`、`server/services/headlessTurn*`、`server/utils/symbolImpact*.js`、`shared/existingFileEditScope.js`、`server/adapters/existingFileEditScope.js`、`server/services/chatToolSpecOrdering.js` 与 `toolDiscovery.js` 提取。
2. **网页生成去卡死与视觉质量升级**：`shared/webpagePromptPolicy.js`、`src/data/skillCatalog.js`、`server/services/jobPromptBlocks.js`、`server/utils/skillQuality.js`、`server/services/chatToolSelection.js`、非 Git `<workspace>` 基线验真与 `"继续"` 授权继承。
3. **前端工作台、统计视图与暂停体验**：`src/pages/ChatSplit/**`、`src/components/**`、`src/i18n/**`、`src/index.css`、`src/lib/**`。
4. **公开榜单适配器、CI 门禁与工程护栏**：`.github/workflows/ci.yml`（新增无条件 `quality-gates` 作业）、`benchmarks/swe-bench/{run-swe-bench,sweBenchGit,scoreSweBenchRun}.mjs` 拆分（全部 `<= 600` 行）、`scripts/verify-frozen-release.mjs` 证据目录诚实分类、`.gitignore` 排除 `.agent/` 并执行 `git rm --cached -r .agent`。
5. **契约单测、AST 层边界门禁与权威文档/回执**：`tests/layerBoundaries.test.js`、`tests/webpageSpeedAndQuality.test.js`、`tests/symbolImpact.test.js`、`tests/headlessTurnCompletion.test.js`、`tests/turnToolsConfig.test.js`、`tests/turnEventBoundaryPayload.test.js`、`tests/chatToolSpecOrdering.test.js`、`docs/{CURRENT_STATE,TASK_ACCEPTANCE,WORKTREE_REVIEW,DEBT}.md` 及最新 `docs/review-evidence/*/verification.json` 冻结回执。

## 可重复盘点

```bash
node scripts/review-worktree.mjs > review.json
```

只读输出候选分组、依赖顺序与跨批相对导入。不会读取凭据、改写索引或操作远程。

## 落地与边界纪律

- 本地原子提交后通过 `npm run verify:receipt:check -- --strict-head` 复验源码哈希闭环；未获用户明确授权前**不执行 `git push` 或发布 Release**。
- `tests/layerBoundaries.test.js` 通过零依赖 AST 扫描冻结现有跨层耦合上限（`shared` 零反向依赖、`services/adapters/utils/plugins -> routes` 零违规、非组合根 `core -> services` `<= 1`、`adapters -> services` `<= 51`、`services -> adapters` `<= 89`），只允许下降不允许回涨。
- 公开榜单官方分（SWE-bench Verified / Terminal-Bench 2.0）、非 Docker Windows 文件系统/网络隔离（`DEBT-NET-002`）与 Windows 安装包代码签名（`DEBT-RELEASE-001/002`）仍诚实保持 Open。
