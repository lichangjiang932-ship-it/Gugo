# Gugo 仓库指令审计 · 2026-12-31

基线为 Gugo-main 的 fbbdc66。两项静态诊断中，完整指令相对极简指令的中位数增益均为 0 分。极简版保留产品定位、授权、隔离与副作用判断，依据是项目决策和误操作代价。各保留句的独立提分效果存疑。

## 上下文成本

| Windows 工作树口径 | 原值 | 现值 |
|---|---:|---:|
| Gugo 启用指令后 readWorkspaceInstructions().text 的 UTF-8 字节，含标题 | 10687 | 666 |
| 两个根文件合计字节 | 11563 | 635 |
| 两个根文件合计行数 | 119 | 10 |
| 两个根文件估算 token | 3671 | 208 |
| 按 Claude 原阅读要求计入两份交接资料的文件字节总数 | 26954 | 635 |
| Gugo 在该根目录实际选择的文件数 | 1 | 1 |
| 默认开发 Skill / 产品种子 SKILL.md | 0 / 7 | 0 / 7 |

[文件清单](inventory.csv) 收录原工作树 271 份 Markdown 和 26 份相关配置、清单或夹具。以 UTF-8 原始字节计量，粗估 token 为 ASCII 字符数除以 4 加非 ASCII 字符数，逐文件向上取整。Claude 一栏是指示阅读量，实际宿主加载存疑。排除仓外副本、依赖、临时与构建目录、SVG 图形和本轮审计输出。未找到项目级 .cursorrules、.cursor/rules、.claude/rules、.gugo/rules 或开发 Skill。

[规则去向](rules.csv) 按原始行号索引，合并连续同类条款。普通参考、产品材料和历史证据按文件统一归入按需，例外按行覆盖。没有对所有按需段落做独立因果验证。server/services/workspaceInstructions.js 只取同目录首个匹配文件，加适用模块规则。server/services/skillRegistry.js 的 listRuntimeSkillCatalog 省略技能正文。seed/skills 属于产品导入材料，删除可能通过 seedSystemSkills 清理已安装系统技能。评测目录内的 AGENTS.md 用于夹具。

## 消融计分卡

| 任务 | A 完整 | B 领域 | C 极简 | 各组中位数 |
|---|---|---|---|---|
| 子目录覆盖、顺序、范围与关闭开关 | 100 / 100 / 100 | 100 / 100 / 100 | 100 / 100 / 100 | 100 |
| 本地窗口来源、工具与故障转移 | 100 / 100 / 100 | 100 / 100 / 100 | 100 / 100 / 100 | 100 |

[题面、输入模板、冻结答案、权重及逐次回复](trials.json)。18 个独立本地稀疏克隆分支，起点一致且 git status --porcelain 为空。每次从对应副本拼接题面、指令和完整单模块源码，交给独立会话，fork_context=false，继承同一模型和推理配置。A 取 Gugo 实际选中的原 AGENTS.md 全文，B 取原文件指定行，C 取新版正文。三组均无项目开发技能。每次限一轮、禁止工具和写入。独立时间和推理预算限制、内部工具轨迹及精确 token 存疑。

评分器只接收题号及回复，严格比对 JSON 值与类型，评分后关联分组。前 3 项共 35 分，4–6 项共 25 分，第 7–10 项分别为 15、10、10、5 分。只读题把原开发量表中的回归、架构和改动范围改作具体行为预测，第十项核对静态验证声明。评分输入没有分支、提交、会话或分组信息，执行者可见调度和回复。两题各 9 个行为值另用真实函数运行复核，全部吻合。

预设剪枝阈值为完整组中位数领先极简组至少 2 分且可归因。两题均满分，无重复失败。未提供的 296 个文件逐个标在清单中。文件选择由实验者固定，无法推断自由检索时的打开率。静态诊断存在满分效应，编码、跨文件恢复、真实 Claude 交接以及单条规则的收益存疑。

## 反作用和执行证据

- 原 CLAUDE.md 第 11 行要求阅读旧交接页，后者第 5–21 行指向 Gugo-task-verification-hardening。删除强制跳转、开场提示和旧计划，保留历史验收数据。误改其他副本的实际发生率存疑。
- 原 AGENTS.md 第 19–26 行固定等待、工具名称和写入 .agent/ 的要求与当前宿主、授权及 .gitignore 第 121 行存在冲突。删去这些要求，耗时收益存疑。
- CONTRIBUTING.md 第 66–67 行列五种语言，tests/i18n.test.js 只接受 zh/en。替换成 i18n:check。内核文档重复的路径清单改指向实际扫描器。
- 两个新增架构断言覆盖 server 静态加载 express、fastify、koa 和 services 静态加载 react、react-dom，含子路径。计算生成的动态模块名及代理包覆盖存疑。根文件测试约束共计 100 行和单一引用。scripts/run-tests.js 自动发现，.github/workflows/ci.yml 的 npm test 分片执行。
- 隔离副本逐个注入 react/jsx-runtime、react-dom/server、express、fastify、koa，以及合计 101 行、重复 Claude 正文，7 次均命中预期失败。未改动工作树业务代码。

## 本地复核

Windows 默认临时目录的 realpathSync 遇到 EPERM，改用项目 .tmp 作为 TMP 和 TEMP。默认 Node 24 与本机 SQLite ABI 127 不兼容，按 .nvmrc 使用 Node 22.20.0。下列定向测试 234 通过、0 失败、1 跳过（文件符号链接不可用）。边界检查扫描 84 个文件，新增、过期与未解析项均为零。翻译检查两种语言各 4203 键、引用缺失 0。定向 ESLint、git diff --check 通过。全仓回归、远程 CI、桌面应用及真实外部模型调用未验证。

```text
node scripts/run-tests.js tests/workspaceInstructions.test.js tests/layerBoundaries.test.js tests/endpointProfile.test.js tests/workspaceInstructionScope.test.js tests/controlMarkerRegistry.test.js tests/promptCompiler.test.js tests/i18n.test.js tests/dbMigrationRegistry.test.js tests/modelFailoverSafety.test.js tests/seedSystemSkills.test.js tests/i18nHardcoded.test.js tests/loopKernelBoundary.test.js tests/codeDebt.test.js
node scripts/check-loop-kernel-boundary.mjs --check
node scripts/check-i18n-keys.mjs
node node_modules/eslint/bin/eslint.js --max-warnings 0 tests/layerBoundaries.test.js tests/workspaceInstructions.test.js scripts/generate-model-catalog.mjs
git diff --check
```
