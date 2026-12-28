# Gugo

> 工程当前状态、权威契约、开放债务和验收入口统一见 [docs/CURRENT_STATE.md](docs/CURRENT_STATE.md)。日期报告只保留历史证据。

**简体中文** | [English](README.en.md)

> 开源、免费、本地优先的 Windows 桌面 Agent — Agent · Skill · Memory · Tool · Subagent · Job
> 桌面端是主要产品形态，网页用于过渡和开发；默认本机单用户免登录，模型端点由使用者自行配置。

Gugo 是开源 BYOK（Bring Your Own Key）项目：不内置支付、充值、余额、套餐、订阅或按量收费系统。模型及连接器可能产生的费用由用户自行选择的上游 Provider 直接收取；Gugo 只可在用户显式启用时，依据用户填写的费率做本地只读估算，默认关闭。估算结果绝不影响模型调用、权限、限流、自我进化、晋升或回滚。

<p align="center">
  <img src="https://img.shields.io/badge/React-19-6366f1?logo=react" alt="React 19" />
  <img src="https://img.shields.io/badge/Node.js-22_LTS-10b981?logo=node.js" alt="Node 22 LTS" />
  <img src="https://img.shields.io/badge/SQLite-WAL-2e8fa3" alt="SQLite WAL" />
  <img src="https://img.shields.io/badge/Vite-8-ec4899?logo=vite" alt="Vite 8" />
  <a href="https://github.com/lichangjiang932-ship-it/Gugo/actions/workflows/ci.yml"><img src="https://github.com/lichangjiang932-ship-it/Gugo/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI" /></a>
  <a href="https://github.com/lichangjiang932-ship-it/Gugo/releases"><img src="https://img.shields.io/github/v/release/lichangjiang932-ship-it/Gugo" alt="Latest release" /></a>
  <img src="https://img.shields.io/badge/license-MIT-green" alt="MIT" />
</p>

---

## 这是什么

一个**开源、免费的本地桌面 Agent**，主要通过 Windows Electron 应用使用；保留网页作为过渡和开发界面。Node.js HTTP 与 SQLite 在本机承载执行和数据，模型由用户选择和配置。既能回答和处理文本，也能通过经过授权的工具完成文件、代码、资料和产物任务；任务完成以真实执行与验证为依据。

Windows 安装包与自动更新元数据见 [GitHub Releases](https://github.com/lichangjiang932-ship-it/Gugo/releases)。

设计方向是 Pi 式的清晰内核、Codex 式的执行循环、OpenWorker 式的本地状态归属，以及 DeepSeek Harness 式的插件扩展。WorkBuddy 仅作为技能/插件使用方式的参考，不作为任务完成控制的依据。

| 边界 | Gugo 的职责 |
|---|---|
| 极简内核 | 版本化 loop、事件与工具执行契约；应用功能由宿主能力组合 |
| 任务闭环 | 流式输出、工具执行、审批、验证、检查点、恢复与有界重试 |
| 技能插件 | 可发现的能力和资源、权限范围、生命周期与兼容性检查 |
| 本地优先 | 本地数据与明确目录身份；应用控制的出网经过统一政策 |
| 界面 | 让用户看见进度、结果、阻碍和下一步，不用内部成功文案冒充验证 |

最新全仓冻证、3 厂商真实模型评测基线见 [当前工程状态](docs/CURRENT_STATE.md)，开放债务见 [DEBT.md](docs/DEBT.md)，早期审计背景见 [通用 Agent 审计与验收记录](docs/GENERAL_AGENT_AUDIT_2026-09-07.md)。本地优先不等于任意脚本已经具备 OS 级网络隔离；也不保证所有模型都能无监督完成任意任务。

---

## 核心能力

### Agent 工作台与执行内核
- 多模型流式 SSE 输出 · 工具调用循环 · `[[choice:...]]` 结构化选项与内联澄清交互 · `@mention` 文件/符号引用
- 写后真实核验、逐需求语义验收与相位隔离内核：14 阶段循环经由 TypeScript/AST/运行态三重检查的只读依赖端口（每阶段 0–6 键，`s.d` 243 → 19，`server/services/loop/` 当前为 84 文件 / 25,052 非空行，历史精简记录见 `docs/STATE_HISTORY.md`）与可写状态表面执行（`runtimePhaseSurface.js`），搭配先读后改守卫（`FILE_READ_REQUIRED`）、`light` 模式落盘 SHA-256 / Git / 有界文件系统变更核验（支持已删除临时草稿目录子文件对账，零假完成与零误伤假阴性）、逐需求语义目标验收与 fail-closed 独立复核（`semanticGoalAcceptance.js` / `taskReviewer.js`）、跨轮受信任文件索引（`trustedSessionFileIndex.js`）、本地读证据门禁与终局断言对账
- 稳定性与传输硬化：默认纯会话 3 工具极简底盘（`958 B`）、编码回合 14 工具瘦身底盘（`7,881 B`，`-41.8%`）与重产物创作 7 工具精简底盘（PPT wire `-51.5%`，按需 `search_tools` 增量恢复）、`o1/o3/o4/gpt-5/gpt-6` 固定温度兼容、流式退化思考循环早停、线缆 Schema 预算投影（保留 `additionalProperties` / `pattern`，按需展开修复分支）与出站 HTTP DNS 钉扎（兼容环境代理纵深防御）
- 公开基准适配与可复现遥测：内置 [Terminal-Bench 2.0 (Harbor) & 1.x (Tmux)](benchmarks/terminal-bench/README.md)（`npm run bench:terminal`）、[SWE-bench Verified & 100 题确定性分层采样器](benchmarks/swe-bench/README.md)（`npm run bench:swebench`）与 [OfficeBench 多格式独立 OOXML 评估适配器](benchmarks/office-bench/README.md)（`npm run bench:office`），严格分离公开榜单与自建套件口径并统一输出假完成率、工具失败率、Wire 漂移、KV 缓存命中与 TTFT 遥测
- 上下文微压缩与结构化状态延续：自动折叠过期文件读与重复命令、`0.75` 水位无损优先压缩，摘要显式区分修改/已读文件并保留失败诊断、`manage_todos` 清单与未闭环验证债
- 12 + N 种内置技能（PPT 大师 / 网页生成 / 调研 / 翻译 / 代码审查 / 项目规划 …），支持受信任项目的 `.claude/CLAUDE.md` 与 `.claude/.gugo/rules/*.md` 规则发现及缓存友好的 Turn-0 `# Project Snapshot`
- 子代理（`explore` / `plan` / `general`）：在独立上下文中运行；`explore`/`plan` 具备只读 Git 审查能力（严禁写工具）；批量执行自动串行化同工作区写任务，并支持 `max_turns` 与 `isolation: 'worktree'` 独立 detached Git worktree 隔离、diff 采集与自动清理
- `/goals <目标>` 创建可恢复的后台 Goal：先生成可编辑计划并等待显式批准，再按计划执行、验证并记录检查点；即使全局审批设为全部放行，Goal 的首次计划仍不会跳过批准

### Artifact 渲染（差异化亮点）
- PPT：layout 控制（cover / section / kpi / chart / statement / split / process / quote / bullets / end）
- Word / Excel：直接生成可下载文件
- React 沙箱 + HTML Deck 实时预览、预览批注条与文件快照 Diff 查看
- 主题：noir / paper / ocean / forest

### 记忆与检索系统
- Memory 中心（type / title / slug / pinned / source）：支持中英文停用词相关性检索、标题新鲜度警告标注与按工作区隔离 `project` 记忆
- 知识图谱：entity ↔ relation ↔ observation 三要素，跨会话持久
- 本地会话 bigram 索引检索：分片可取消异步搜索，10 万条消息最坏无命中 `<1ms`
- Reasonix 集成：钉记忆 / TODO / effort 滑块 / session meter 仪表盘 / 会话 Trace 与统计视图

### 工具与集成
- 工作区文件系统：`read_file` / `write_file` / `edit_file`（缩进空白容错与原子 `edits[]` 多段编辑）/ `apply_patch`（4 级容错匹配、`@@` 锚点定位、`*** Move to:` 重命名回滚）/ `rewind_files` 快照回滚；写入后内置 `<5ms` AST / JSON / YAML 即时语法诊断
- Shell 执行：默认 `SHELL_SANDBOX_MODE=auto`，优先使用符合配置要求的 Docker，否则按宿主策略使用平台可用的限制（详见[配置说明](docs/CONFIGURATION.md)），只读 `bash_exec` 支持并行执行（`run_command` 严格保持独占审批），危险命令拦截，去 ANSI 独立 `stdout`/`stderr` 20% 头部 / 80% 尾部截断，完整日志落盘 `tool-logs/` 支持范围化只读回读
- 插件与 IDE 生态：全部 6 类插件（`ppt-theme` / `prompt-template` / `asset-pack` / `agent-template` / `skill-bundle` 零 JS 声明式资源槽位 + 沙箱化 `transformer`）均支持运行态 enable / hot-reload / disable / rollback / 启动恢复，内置 HTTPS-only、DNS 钉扎、Ed25519 签名目录与 SHA-256 校验的事务化远程注册表（永不自动激活）；并附带零依赖本地优先 VS Code 扩展 [extensions/gugo-vscode/](extensions/gugo-vscode/README.md)（严格 CSP nonce SSE 聊天侧栏、原生 `vscode.diff` 并排预览、实时工作区诊断修复、多文件上下文选择与侧栏交互审批）
- Git workbench：`git_status` / `git_diff` / `git_log` / `git_blame`（只读免审批）/ `commit`
- 代码理解：`grep_code` / `find_symbol` / `list_imports` / `lsp`
- 图片：`image_info` 检查格式、尺寸和方向等元数据；`image_transform` 支持格式转换、缩放、裁剪、旋转、翻转、灰度、模糊、锐化与归一化
- 音视频：`media_probe` 检查流、编码和时长；`media_transform` 支持剪辑、转码、提取音频、抽帧、变速、生成 GIF、烧录字幕、兼容性诊断/重编码拼接、音量调整与 `denoise_audio` FFT 降噪
- PDF：`pdf_info` 检查页数、元数据和表单，`pdf_text` 按页提取文本及可直接用于覆盖的坐标；`pdf_transform` 支持合并、拆分、旋转、中文水印、中文表单填写与坐标式文字遮盖重绘
- 批量文件：`archive_list` 不落地预览 ZIP 与 RAR4/RAR5，`archive_create` 流式创建 ZIP，`archive_extract` 安全解压 ZIP 与 RAR4/RAR5，`batch_rename` 分阶段批量重命名文件或整个目录，`file_hash_manifest` 流式生成 SHA-256 清单和精确重复组（不会自动删除文件）
- 反思工具：`manage_todos` / `reflect` / `request_clarification` / `goal_plan_propose`

图片、音视频、PDF 和归档工具按已授权路径处理二进制文件，不经过普通 `read_file` 的 5 MB UTF-8 通道；成功生成的图片、媒体、PDF 和 ZIP 会异步复制到受管 Artifact 目录并返回下载链接。普通文本读取的 5 MB 上限仍然保留。

已知边界：`archive_list` / `archive_extract` 支持单卷、未加密的 ZIP32 与 RAR4/RAR5，`archive_create` 只创建 ZIP32；不支持 ZIP64、加密或多卷归档，也不创建 RAR。PDF `overlay_text` 使用 PDF 点坐标（左下角为原点）覆盖指定矩形后以随应用捆绑的 CJK 字体绘制一行文字，不会修改或重排底层文本流。内建 PDF 工具不提供 OCR、PDF↔Word 或任意段落重排；已安装 LibreOffice 时可通过受控 Shell 做需视觉复核的尽力转换。自定义字体是脚本型 Skill，不是内建字体编辑器，需要已授权的读写目录、`bash_exec`，以及外部 FontForge 或 Python `fontTools`。

### MCP 客户端
- stdio + Streamable HTTP + Legacy SSE，工具发现 / 调用 / 自动重连
- 命令白名单 + 工具审计

### 模型与 Browser
- 设置页可新增用户隔离的 OpenAI 兼容 Provider：Base URL、API Key、模型列表、自定义 Headers 与默认模型
- 本机 Edge/Chrome DevTools 自动化：打开、快照、点击、输入、等待、截图、控制台诊断与关闭
- API Key 只保存在服务端，列表与编辑响应均脱敏

### 鉴权 / 安全
- 邮箱验证码 + 邮箱密码双通道（60s 倒计时防刷）
- 用户隔离（v2/v3 migration · 所有数据带 user_id）
- CSP / CORS / 安全 Headers / SSRF 守卫
- 敏感 env 屏蔽 · tool_audit 全闭环
- 速率限制（rateLimiterBudget）

### 审批门控（对标 openworker 的 check-in）
- 服务端 **pause / resume 原语**：后台任务与子代理执行高风险工具前挂起，等人决定
- **收件箱**：批准 / 拒绝 / **改写参数后再批准**——单次调用粒度，不是「按工具名一刀切」
- 风险分级按**具体参数**判定：`bash_exec` 命中危险命令黑名单升 high、写文件越出工作区升 high、`fetch_url` 只拦非安全方法、`apply_patch` 的 `dry_run` 直接放行
- 决策权威在 DB，进程重启后挂起的审批仍可决策；等待中的任务不会被崩溃恢复重跑
- `APPROVAL_MODE=off | unattended | all` 控制审批队列是否可用；`off` 对未授权危险操作保守拒绝，只有用户显式选择 `bypass` 才会全放行

---

## 架构

```
浏览器 (React SPA)
   │
   ├── /api/* ──→ Node.js HTTP Server（零框架）
   │      ├── adapters/modelProxy.js      ─ 模型配置、聊天 HTTP 编排与兼容门面
   │      ├── adapters/modelStreamingTransport.js ─ Provider 流、超时与增量协议适配
   │      ├── adapters/authAccount.js     ─ 鉴权 / 密码 / 验证码
   │      ├── services/jobRuntime.js      ─ 后台作业编排
   │      ├── services/subagentRuntime.js ─ 独立上下文子代理
   │      ├── services/skillRegistry.js   ─ 技能系统 + seed
   │      ├── services/memoryStore.js     ─ 记忆中心
   │      ├── services/knowledgeGraph.js  ─ 三要素图
   │      ├── mcp/               ─ MCP 客户端
   │      ├── routes/hooksRoutes.js       ─ pre/post tool use hooks
   │      ├── routes/compactionRoutes.js  ─ 上下文压缩
   │      └── routes/reasonixRoutes.js    ─ 钉记忆/TODO/effort
   │
   └── SQLite (WAL, better-sqlite3)
        ├── users / sessions / verify_codes
        ├── jobs / job_steps / job_artifacts / job_events
        ├── skills / skill_assets / mcp_servers / hooks
        ├── memories / memory_links / pinned_memories / todos
        ├── entities / relations / observations
        ├── subagent_runs / subagents_custom
        ├── compaction_archive / tool_audit
        ├── pending_approvals          ← 挂起的工具调用 + 决策结果
        └── effort_settings / session_meters
```

技术栈：React 19 · Vite 8 · Tailwind CSS 3 · Framer Motion · Node.js 22 LTS（`.nvmrc = 22`，兼容 20.19+ / 24.x）· better-sqlite3 · JSDOM · JSZip · Zod · PPTXGenJS · @e965/xlsx

仓库有 1,400 个自动化测试文件，含独立运行的离线套件。[P0 冻结回执](docs/review-evidence/dot-p0-reliability-2026-12-28-final/README.md)记录了 1,399 个常规测试文件、12,021 个通过用例，另有 82 项离线测试和 14 项文档工作流评测。[P1 运行时评测](docs/P1_RUNTIME_EVALUATION.md)新增 14 项虚假完成与对照测试。多厂商 v2 与困难多文件实测套件（详见 [CURRENT_STATE.md](docs/CURRENT_STATE.md)）· Windows/Linux CI · 零后端框架依赖

---

## 路线图

公开路线与问题跟踪见 [GitHub Issues](https://github.com/lichangjiang932-ship-it/Gugo/issues)，发布记录见 [GitHub Releases](https://github.com/lichangjiang932-ship-it/Gugo/releases)。

**已完成**：
- [x] **v0.5**：plugin SDK 真消费 + agent-template
- [x] **v0.6**：agent-MEMORY DB v6 + session sticky agent + ChatHeader 切换器
- [x] **v0.7**：跨标签页 storage 同步 + Templates 弹层 preview + import 撞名重命名
- [x] **v0.8**：Memory 管理视图加 agent 绑定 UI（filter chip / list badge / editor select）
- [x] **v0.9**：Agent 角色卡 zip 导出/导入（对齐 openhanako）
- [x] Cron / 调度层（配置和行为见 [调度文档](docs/SCHEDULING.md)）

后续计划以 [GitHub Issues](https://github.com/lichangjiang932-ship-it/Gugo/issues)
和 Milestones 中的公开条目为准，避免在 README 中维护容易过期的内部清单。

参与开发前请阅读 [CONTRIBUTING.md](./CONTRIBUTING.md) 与 [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md)。

---

## 快速开始

第一次安装或准备长期运行，请先阅读 [《Gugo 操作手册》](./docs/OPERATION_GUIDE.md)。手册包含环境要求、模型配置、开发/生产/Docker 启动、可选多用户认证、备份恢复、升级、安全注意事项和常见故障处理。

```bash
git clone https://github.com/lichangjiang932-ship-it/Gugo.git
cd Gugo
npm install
cp .env.example .env   # 默认 AUTH_MODE=local，仅本机免登录使用
npm run dev            # 前端 HMR（默认 :5175）
# 或：
npm run local          # 生产模式：build + 启动 Node server
```

打开 `http://127.0.0.1:5175`，无需注册或登录。应用会直接把服务启动目录（或显式配置的 `WORKSPACE_ROOT`）作为默认工作区，不显示首次配置向导；如需更换目录、收紧文件/Shell/Git 能力或调整审批模式，可随时进入「权限中心」。随后进入「设置 → 模型」添加自己的 OpenAI 兼容、Anthropic、Gemini、Ollama 或 LM Studio Provider；项目不附带可用的模型 API Key。也可以在 `.env` 中配置服务端默认模型。

Docker：

```bash
docker compose up -d
```

Compose 默认只把端口绑定到宿主机 `127.0.0.1`。若要从局域网或公网访问，必须先设置 `AUTH_MODE=multi_user` 并配置 SMTP，再显式设置 `DOCKER_BIND_ADDRESS=0.0.0.0`；公网还必须使用 HTTPS 与可信反向代理。

### 自定义模型与外部 MCP 应用

默认本地模式下可直接在「设置 → 模型」新增模型 Provider，也可通过 `~/.gugo/settings.yaml`（按文件修改时间热加载）或一等 [Magpie 插件](magpie-plugin/README.md) 统一管理模型目录。模型配置会自动用于聊天、诊断、后台任务和子代理；留空 API Key 可保留原密钥。启用 `AUTH_MODE=multi_user` 后，各用户登录后分别配置自己的 Provider。

可选的 Windows 桌面控制预设（Windows Desktop MCP）需显式安装确认、默认关闭遥测与 `autoApprove`，与工具执行审批分离，且不构成 OS 沙箱；详见 [EXTERNAL_EXECUTION_AND_DESKTOP_MCP.md](docs/EXTERNAL_EXECUTION_AND_DESKTOP_MCP.md)。

Browser 工具需要受支持的 Node.js 版本（`^20.19.0`、`^22.13.0` 或 `>=24.0.0`）以及已安装的 Edge/Chrome。默认自动探测浏览器，也可在 `.env` 设置 `BROWSER_EXECUTABLE_PATH`；仅受限 CI/沙箱环境才使用 `BROWSER_NO_SANDBOX=1`。普通 snapshot 会有界遍历 open Shadow DOM 与同源 iframe；跨源 iframe 必须先调用 `browser_frames`，再用返回的 `frameId` 调用 `browser_switch_frame`。宿主会在创建独立 CDP isolated world 前重新验证 frame URL 与当前用户的 connected-app 所有权；frame 导航后旧 context 立即失效，必须重新列举和切换。

视频/音频剪辑、转码、抽帧、拼接、音量调整和降噪需要 `ffmpeg` 与 `ffprobe`。官方 Windows 桌面包从 Electron `resources/bin` 自带 sidecar；源码或自托管部署可将它们加入 `PATH`，或用 `GUGO_FFMPEG_PATH` / `GUGO_FFPROBE_PATH` 指向绝对路径。详见 [配置说明](docs/CONFIGURATION.md#媒体工具可执行文件)。

从左侧「连接」进入 Access 中心（Hash 路由为 `/#/access`）。目录中的 Browser 应用是打开对应网站的浏览器入口，不代表原生 API 集成；Notion、GitHub、Slack 与 Google Drive 才提供可被 agent 结构化调用的原生连接，并支持 OAuth 一键授权（配置 `APP_PUBLIC_URL` 与对应 OAuth Client 环境变量），未配置时仍可手工填 token。飞书使用企业自建应用的 App ID / App Secret，个人微信使用二维码扫码。OAuth 握手使用一次性 state、PKCE（GitHub/Google Drive）与 10 分钟持久会话，凭据探测成功后才启用；GitHub 默认仅请求 `read:user`，Slack 默认仅请求公开频道读取范围，Google Drive 默认仅请求 `drive.readonly`，额外 scope 必须通过对应 `*_OAUTH_SCOPES` 显式开启。Google Drive access token 到期后会使用服务端保存的 refresh token 自动续期。凭据只保存在服务端，返回前端时会脱敏。Access 中心还提供常用 MCP Server 的一键安装预设（Chrome DevTools、Fetch、Sequential Thinking、Memory、Playwright），装完即可在对话中直接调用其工具。

MCP OAuth 的 pending state 加密持久化并原子单次消费，服务重启不会中断 10 分钟内的授权。反向代理部署必须设置 `APP_PUBLIC_URL`；默认不会采信 `Host` 或 `X-Forwarded-*` 来生成回调地址，只有代理已清除外部伪造头时才可设置 `TRUST_PROXY=1`。自定义 bridge webhook 必须用时间戳参与 HMAC 签名，并会拒绝超过 5 分钟的请求与重复投递；请求头和签名格式见 [配置说明](docs/CONFIGURATION.md)。

连接器 token、模型 API key 与自定义模型请求头使用 AES-256-GCM 加密后再写入数据库。默认会在数据库旁原子生成权限受限的 `.credentials.key`；如果系统无法把该文件限制为仅当前 OS 用户可访问，凭据读写会拒绝继续并提示 `CREDENTIAL_VAULT_KEY_PERMISSIONS_UNSAFE`，不会在弱权限下使用密钥。此时请修复文件 ACL/权限，或通过 `CREDENTIAL_ENCRYPTION_KEY` 注入 32 字节主密钥；也可用 `CREDENTIAL_KEY_PATH` 指定密钥文件。请把数据库和密钥分开备份；密钥丢失后密文无法恢复。旧版本的 JSON/base64 凭据会在首次读取时自动迁移为密文。

对外 MCP Server 位于 `http://<服务器地址>:5175/mcp`。先在「手机入口 / LAN Access Keys」创建 `ymak_...` 密钥，再作为 `Authorization: Bearer <key>` 使用。Claude Desktop、Cursor 和兼容 JSON 导入的客户端可配置：

```json
{
  "mcpServers": {
    "gugo": {
      "type": "http",
      "url": "http://127.0.0.1:5175/mcp",
      "headers": { "Authorization": "Bearer ymak_YOUR_ACCESS_KEY" }
    }
  }
}
```

Codex 的 `.codex/config.toml`：

```toml
[mcp_servers.gugo]
url = "http://127.0.0.1:5175/mcp"
http_headers = { Authorization = "Bearer ymak_YOUR_ACCESS_KEY" }
```

Cherry Studio 选择 `Streamable HTTP`，URL 填上述 `/mcp` 地址，并添加同一个 Authorization Header。跨设备连接时请把 `127.0.0.1` 换成运行本项目机器的局域网地址；生产公网部署应使用 HTTPS。

---

## 环境变量

| 变量 | 必填 | 说明 | 默认值 |
|---|---|---|---|
| `AUTH_MODE` | 否 | `local` 本机免登录；`multi_user` 启用登录与用户隔离 | `local` |
| `MODEL_BASE_URL` | 否 | 服务端默认模型 API 地址；也可在设置页按用户配置 | — |
| `MODEL_NAME` | 否 | 服务端默认模型名 | — |
| `MODEL_API_KEY` | 否 | 服务端默认模型 API Key | — |
| `MODEL_NAMES_VISION` | 否 | 视觉模型名（逗号分隔） | — |
| `MAIL_SERVER/MAIL_PORT/MAIL_USERNAME/MAIL_PASSWORD` | 多用户部署必填 | 邮箱验证码服务；本地模式不需要 | — |
| `WORKSPACE_FS_ENABLED` | 否 | 工作区文件工具开关；在「本地文件」显式授权的路径不受此开关限制 | `0` |
| `WORKSPACE_SHELL_ENABLED` | 否 | 共享 `WORKSPACE_ROOT` 的 Shell 工具开关 | `0` |
| `SHELL_SANDBOX_MODE` | 否 | `auto` 优先选 Docker，也可显式指定 `os`、`docker` 或 `host` | `auto` |
| `SHELL_REQUIRE_OS_ISOLATION` | 否 | 设为 `1` 后拒绝非 Docker 执行，镜像须固定 SHA-256 摘要 | `0` |
| `LOCAL_CODE_EXECUTION_ENABLED` | 否 | 用户授权 `read_write` 目录的代码执行开关；本机回环模式默认开启，远程/多人默认关闭 | 自动 |
| `CODEX_APP_SERVER_ENABLED` | 否 | 仅精确值 `1` 启动外部 OpenAI Codex CLI `app-server` 子进程；该 CLI 可能按自身配置联网 | `0` |
| `WORKSPACE_GIT_ENABLED` | 否 | Git 工具开关 | `0` |
| `WORKSPACE_ROOT` | 否 | 工作区根目录 | `process.cwd()` |
| `WORKSPACE_SHARED_TRUSTED` | 否 | 单机可信环境跳过逐用户工作区信任 | `0` |
| `GUGO_FFMPEG_PATH` | 否 | `ffmpeg` 可执行文件绝对路径；优先于桌面 sidecar 和 `PATH` | 自动探测 |
| `GUGO_FFPROBE_PATH` | 否 | `ffprobe` 可执行文件绝对路径；优先于桌面 sidecar 和 `PATH` | 自动探测 |
| `APP_PUBLIC_URL` | 否 | OAuth 回调使用的固定公网 origin | — |
| `TRUST_PROXY` | 否 | 信任反向代理转发头（代理必须先清洗） | `0` |
| `MCP_STDIO_ALLOWED_COMMANDS` | 否 | MCP stdio 命令白名单 | `npx,node,uvx,…` |
| `MCP_SERVER_ENABLED` | 否 | 开启对外 `/mcp` Streamable HTTP Server | `1` |
| `MCP_RATE_LIMIT_PER_MINUTE` | 否 | `/mcp` 每来源 IP 每分钟请求上限 | `300` |
| `MCP_MAX_BODY_BYTES` | 否 | `/mcp` 单请求最大字节数 | `1048576` |
| `APPROVAL_MODE` | 否 | 审批队列策略：`off` 保守拒绝未授权危险操作，`unattended` / `all` 启用逐次审批；不会覆盖用户权限档位 | `unattended` |
| `APPROVAL_TIMEOUT_MS` | 否 | 审批超时（超时视同拒绝） | `86400000` |
| `TURN_EVENT_RETENTION_DAYS` | 否 | 服务端聊天事件整轮保留天数 | `30` |
| `TURN_EVENT_MAX_TERMINAL_TURNS_PER_USER` | 否 | 每用户最多保留的终态轮次事件 | `1000` |
| `TURN_EVENT_CLEANUP_INTERVAL_MS` | 否 | 聊天事件保留清理检查间隔（毫秒） | `300000` |
| `APP_DATA_DIR` | 否 | 数据目录 | `server-data/` |
| `APP_DB_PATH` | 否 | SQLite 路径 | `server-data/app.db` |
| `SERVER_PORT` | 否 | HTTP 端口 | `.env.example` 为 `5175`，未配置时服务端回退 `5173` |
| `SERVER_HOST` | 否 | 服务监听地址；本机模式保持回环地址 | `127.0.0.1` |
| `DOCKER_BIND_ADDRESS` | 否 | Compose 在宿主机发布端口的地址 | `127.0.0.1` |

完整列表见 `.env.example`。

> ⚠ `AUTH_MODE=local` 不提供网络访问控制，只适合绑定 `127.0.0.1` 的可信本机。任何局域网或公网监听都必须使用 `AUTH_MODE=multi_user`；公网还需要 HTTPS、SMTP、防火墙和反向代理限流。

> ⚠ **Shell 信任模型**：默认 `SHELL_SANDBOX_MODE=auto`。`host` 需显式选择。Windows Job Object 和 POSIX `ulimit` 只提供进程或资源限制，无法隔离文件系统和网络。开启共享工作区的 `WORKSPACE_SHELL_ENABLED=1`，或在本机回环模式下把目录以 `read_write` 授权给代码执行，都等同于**完全信任**能调用 `bash_exec` 的用户——宿主执行时，命令以 server 进程身份运行。`server/utils/bashGuard.js` 的危险命令黑名单**只防手滑 / prompt-injection 一行 payload，不是安全边界**。若需容器隔离，可配置固定 Docker CLI/镜像并设 `SHELL_SANDBOX_MODE=docker` 与 `SHELL_REQUIRE_OS_ISOLATION=1`；Gugo 会禁网、禁 pull、使用只读 rootfs、降权并限制资源，并在取消/超时/异常后按宿主生成的随机容器名显式清理；清理失败会 fail closed。安全仍取决于 Docker daemon、镜像与宿主内核。

共享工作区的写入、Shell 与 Git 需要用户信任，并受相应全局开关限制。独立的本地文件授权中，只有明确授予 `read_write` 的目录可用于代码执行；单文件、只读和“全部文件”授权都不会获得 Shell 权限。写入型 Shell 命令仍逐次审批。`WORKSPACE_SHARED_TRUSTED=1` 仅适用于单机可信用户，不是安全沙箱。

---

## 命令速查

```bash
npm run dev                  # Vite HMR（默认 :5175）
npm run build                # 生产构建
npm run serve                # 仅启动后端（需先 build；未设 SERVER_PORT 时默认 :5173）
npm run local                # build + 启动
npm run lint                 # ESLint（--max-warnings 0）
npm run typecheck            # 协议类型检查与负向夹具校验
npm run audit:functions -- --check  # 函数长度与复杂度门禁
npm run debt:check           # 架构尺寸、设计 token 与债务门禁
npm test                     # 全量自动化测试（推荐 Node 22 LTS）
npm run eval:offline         # 离线运行时契约评测（82 项测试，含套件汇总）
npm run eval:docs            # 14 项离线文档/产物工作流评测
npm run benchmark:search     # 10 万消息本地 bigram 检索性能基准
# 显式授权后运行真实模型任务集；格式与隔离边界见 docs/LIVE_AGENT_EVALS.md
GUGO_LIVE_EVAL=1 npm run eval:live -- --dataset ./evals/starter-suite-v2.json
GUGO_LIVE_EVAL=1 npm run eval:live -- --dataset ./evals/hard-engineering-suite.json
```

---

## 目录结构

```
Gugo/
├── server/                # Node.js HTTP 服务与 SQLite 数据层
│   ├── appServer.js       # HTTP 入口
│   ├── db.js              # SQLite bootstrap 与 v2-v30 兼容迁移
│   ├── middleware.js      # 安全头 / CORS / CSP
│   ├── adapters/          # 模型、鉴权、浏览器、线缆投影与工具适配器
│   ├── routes/            # HTTP API 路由
│   ├── services/          # Loop、验证、微压缩、子代理 worktree、记忆与集成服务
│   ├── migrations/        # v31+ 独立迁移与版本注册表
│   ├── utils/             # 路径、写后诊断、apply_patch、网络与安全通用工具
│   └── mcp/               # MCP 客户端与服务端
├── desktop/               # Windows Electron 桌面宿主
├── shared/                # 前后端共享的事件契约
├── sdk/                   # 无内部 service 依赖的 JavaScript / Python HTTP SDK
├── magpie-plugin/         # Gugo 一等 Magpie 本地网关插件
├── src/
│   ├── pages/             # 页面与工作区视图
│   ├── components/        # 可复用组件
│   ├── lib/               # 客户端 / 本地 bigram 索引 / 工具 / 解析器
│   └── store/             # 状态 + 持久化
├── evals/                 # v1/v2 双口径、审批模式与困难多文件工程评测套件
├── skill-packs/           # 可分发的 skill 包
├── seed/                  # 系统 skill 静态种子
├── tests/                 # 自动化测试
├── docs/
│   ├── CURRENT_STATE.md   # 唯一现状入口与最新冻证索引
│   ├── DEBT.md            # 开放债务与关闭标准
│   ├── CONFIGURATION.md   # 配置参考
│   ├── KERNEL_BOUNDARY.md # 极简内核边界与完成标准
│   ├── OPERATION_GUIDE.md # 部署与运维
│   ├── LIVE_AGENT_EVALS.md # 真实模型评测说明
│   ├── SDK.md             # 外部宿主 HTTP SDK v1
│   └── SCHEDULING.md      # Cron / 调度说明
└── .github/workflows/
    └── ci.yml             # 测试、覆盖率、安全扫描与镜像构建
```

---

## 贡献

见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

外部宿主可使用不导入内部 service 的 [Gugo HTTP SDK v1](./docs/SDK.md) JavaScript / Python 客户端启动、查询、跟踪、引导、取消和恢复 Turn。插件作者可参阅公开的 [Plugin Compatibility Contract v1](./docs/PLUGIN_COMPATIBILITY_V1.md)，其中包含离线 Marketplace 布局、Ed25519 publisher 签名、兼容/升级政策和可执行夹具。

报告安全问题见 [SECURITY.md](./SECURITY.md)，行为准则见 [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md)。

版本记录见 [CHANGELOG.md](./CHANGELOG.md)，vendored 浏览器资源和运行时依赖的许可证来源见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)。

---

## 致谢与启发

本项目在架构上**借鉴**了：

- [Pi](https://github.com/earendil-works/pi) — 小型循环、模型消息转换与扩展边界
- [OpenAI Codex](https://github.com/openai/codex) — Agent 执行、工具协议、恢复和上下文管理
- [OpenWorker](https://github.com/andrewyng/openworker) — 本地优先、工作目录与状态归属
- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) — 插件、工具发现与技能资源组织
- WorkBuddy — 仅技能/插件的复用方式，不采用其任务完成控制设计
- [openhanako](https://github.com/liliMozi/openhanako) — Manager facade、独立 Hub、Plugin SDK、SessionFile sidecar
- Claude Code、Cursor、OpenAI Codex CLI — Agent 工作流、apply_patch、reflect 节奏
- [Reasonix](https://github.com/esengine/DeepSeek-Reasonix) — 钉记忆、TODO、effort 滑块、session meter

技术栈来自 React / Vite / better-sqlite3 / pptxgenjs 等开源社区。

---

## License

[MIT](./LICENSE)。第三方组件仍适用各自的许可证与版权声明。
