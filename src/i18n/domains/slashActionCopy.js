export const SLASH_ACTION_COPY = {
  "en": {
    "mcp": [
      "MCP",
      "Show MCP server status"
    ],
    "init": [
      "Initialize",
      "Create an AGENTS.md file with workspace instructions"
    ],
    "compact": [
      "Compact",
      "Compact the context of this chat"
    ],
    "feedback": [
      "Feedback",
      "Send feedback about this chat"
    ],
    "continue": [
      "Continue in new chat",
      "Create a new chat carrying the current context"
    ],
    "pet": [
      "Pet",
      "Wake or hide the desktop pet"
    ],
    "new": [
      "New chat",
      "Open a blank chat in the same workspace"
    ],
    "status": [
      "Status",
      "Show chat ID, context, model, and running tasks"
    ],
    "goals": [
      "Goals",
      "Set a goal to keep pursuing"
    ],
    "plan": [
      "Plan mode",
      "Turn on plan-only mode"
    ],
    "help": [
      "Help",
      "List all available slash commands"
    ],
    "clear": [
      "Clear chat",
      "Clear messages in the current chat"
    ],
    "model": [
      "Model",
      "Open the model list or switch models directly"
    ],
    "mode": [
      "Permission mode",
      "Switch approval mode (normal, acceptEdits, plan, bypass)"
    ],
    "effort": ["Thinking effort", "Show levels or set effort for this chat"],
    "budget": ["Model budget", "Show the latest token plan and thinking parameters"],
    "context": [
      "Context",
      "Show or hide the context usage bar"
    ],
    "copy": [
      "Copy reply",
      "Copy the latest assistant reply"
    ],
    "notices": {
      "mcp": "Opened MCP servers.",
      "init": "Creating AGENTS.md.",
      "initFailed": "Could not start AGENTS.md creation.",
      "compact": "Chat context compacted.",
      "budgetDetails": "Output limit {max} · Estimated input {input} · Remaining {remaining} · Thinking {thinking}",
      "effortLevels": "Current effort {current} · Available levels {levels}",
      "effortInvalid": "Invalid effort. Available levels {levels}",
      "effortUnsupported": "This model has no adjustable thinking effort.",
      "compactEmpty": "This chat is still too short to compact.",
      "compactFailed": "Context compaction failed.",
      "feedback": "Feedback saved locally.",
      "continue": "Created a new chat with the current context.",
      "pet": "Desktop pet toggled.",
      "petShown": "Desktop pet shown.",
      "petHidden": "Desktop pet hidden.",
      "new": "Opened a new chat.",
      "goal": "Goal added: {goal}",
      "plan": "Plan mode enabled.",
      "planFailed": "Could not switch to plan mode.",
      "noSession": "No active chat.",
      "blockedWhileRunning": "Finish or pause the current reply before running /{name}.",
      "unknownCommand": "Unknown slash command /{name}. Type /help to list available commands.",
      "skillPromptRequired": "Add a prompt after /{name} before sending.",
      "clearDone": "Cleared the current chat.",
      "copyDone": "Copied the latest assistant reply.",
      "copyEmpty": "No assistant reply to copy.",
      "contextShown": "Context usage bar shown.",
      "contextHidden": "Context usage bar hidden.",
      "modeChanged": "Permission mode switched to {mode}.",
      "modeUsage": "Usage: /mode normal|acceptEdits|plan|bypass",
      "modelSwitched": "Switched model to {model}.",
      "modelNotFound": "Model not found: {model}.",
      "helpList": "Available commands: {commands}",
      "commandFailed": "Slash command failed."
    },
    "continuePrefix": "Continue from this prior context:\n\n",
    "prompts": {
      "init": "Create or update AGENTS.md in the current workspace with concise, practical instructions for working in this repository."
    },
    "petGreeting": "Ready when you are.",
    "statusPanel": {
      "title": "Chat status",
      "chatId": "Chat ID",
      "model": "Model",
      "context": "Context",
      "messages": "Messages",
      "tasks": "Tasks",
      "approval": "Permission mode",
      "running": "running",
      "pending": "pending",
      "noChat": "Draft chat",
      "openTasks": "View tasks",
      "close": "Close status",
      "normal": "Normal",
      "acceptEdits": "Accept edits",
      "plan": "Plan",
      "bypass": "Bypass approvals"
    },
    "mcpPanel": {
      "title": "MCP servers",
      "close": "Close MCP status",
      "loading": "Checking server status…",
      "retry": "Retry",
      "empty": "No MCP servers configured",
      "configured": "configured",
      "connected": "connected",
      "disconnected": "Not connected",
      "tools": "tools",
      "manage": "Manage MCP",
      "loadError": "Could not load MCP server status"
    },
    "feedbackPanel": {
      "title": "Send feedback",
      "close": "Close feedback",
      "placeholder": "What should be improved about this chat?",
      "note": "Feedback is saved on this device only.",
      "cancel": "Cancel",
      "submit": "Save feedback",
      "saved": "Feedback saved.",
      "required": "Write a short note before saving.",
      "failed": "Feedback could not be saved."
    },
    "goalsPanel": {
      "title": "Goals",
      "close": "Close goals",
      "empty": "No goals for this chat yet.",
      "placeholder": "Add a goal to keep pursuing",
      "add": "Add goal",
      "remove": "Remove goal",
      "markDone": "Mark complete",
      "markOpen": "Mark active",
      "active": "Active",
      "completed": "Completed",
      "loading": "Loading plan…",
      "loadFailed": "Could not load the plan.",
      "plan": "Host-verified plan",
      "revision": "revision",
      "awaitingApproval": "Awaiting your approval",
      "approve": "Approve plan",
      "approving": "Approving…",
      "approved": "approved",
      "superseded": "superseded",
      "statusPending": "Pending",
      "statusInProgress": "In progress",
      "statusDone": "Done",
      "statusBlocked": "Blocked",
      "statusSkipped": "Skipped",
      "start": "Start step",
      "reopen": "Reopen step",
      "block": "Block step",
      "skip": "Skip step",
      "verified": "Verified by host evidence",
      "doneNeedsEvidence": "Only the agent can complete a step, by citing a tool call the host can verify.",
      "legacy": "Earlier chat goals",
      "createFailed": "Could not create the goal.",
      "refresh": "Refresh plan"
    }
  },
  "zh": {
    "mcp": [
      "MCP",
      "显示 MCP 服务器状态"
    ],
    "init": [
      "初始化",
      "创建包含工作区说明的 AGENTS.md 文件"
    ],
    "compact": [
      "压缩",
      "压缩此聊天的上下文"
    ],
    "feedback": [
      "反馈",
      "发送有关此聊天的反馈"
    ],
    "continue": [
      "在新聊天中继续",
      "携带当前上下文创建新聊天"
    ],
    "pet": [
      "宠物",
      "唤醒或收起桌面宠物"
    ],
    "new": [
      "新聊天",
      "在同一工作空间中开启空白聊天"
    ],
    "status": [
      "状态",
      "显示聊天 ID、上下文、模型和运行任务"
    ],
    "goals": [
      "目标",
      "设置要持续追求的目标"
    ],
    "plan": [
      "计划模式",
      "开启仅规划模式"
    ],
    "help": [
      "帮助",
      "列出所有可用斜杠命令"
    ],
    "clear": [
      "清空聊天",
      "清空当前会话的所有消息"
    ],
    "model": [
      "切换模型",
      "打开模型列表或按名称直接切换模型"
    ],
    "mode": [
      "权限模式",
      "切换审批模式（normal / acceptEdits / plan / bypass）"
    ],
    "effort": ["思考强度", "查看可选档位或设置当前会话的思考强度"],
    "budget": ["模型预算", "查看最近的令牌预算和思考参数"],
    "context": [
      "上下文",
      "显示或隐藏上下文占用条"
    ],
    "copy": [
      "复制回复",
      "复制最近一条助手回复"
    ],
    "notices": {
      "mcp": "已打开 MCP 服务器。",
      "init": "正在创建 AGENTS.md。",
      "initFailed": "未能启动 AGENTS.md 创建。",
      "compact": "已压缩聊天上下文。",
      "budgetDetails": "输出上限 {max} · 预估输入 {input} · 剩余空间 {remaining} · 思考参数 {thinking}",
      "effortLevels": "当前档位 {current} · 可选档位 {levels}",
      "effortInvalid": "档位无效，可选档位 {levels}",
      "effortUnsupported": "此模型不支持调整思考强度。",
      "compactEmpty": "当前聊天内容较少，暂时无需压缩。",
      "compactFailed": "上下文压缩失败。",
      "feedback": "反馈已保存在本机。",
      "continue": "已携带当前上下文创建新聊天。",
      "pet": "已切换桌面宠物。",
      "petShown": "已显示桌面宠物。",
      "petHidden": "已隐藏桌面宠物。",
      "new": "已开启新聊天。",
      "goal": "已添加目标：{goal}",
      "plan": "已开启计划模式。",
      "planFailed": "切换计划模式失败。",
      "noSession": "当前没有可操作的聊天。",
      "blockedWhileRunning": "当前正在生成回复，请先暂停或等待完成后再执行 /{name}。",
      "unknownCommand": "未识别的斜杠命令 /{name}，输入 /help 查看可用命令。",
      "skillPromptRequired": "请在 /{name} 后输入具体任务内容再发送。",
      "clearDone": "已清空当前会话。",
      "copyDone": "已复制最近一条助手回复。",
      "copyEmpty": "没有可复制的助手回复。",
      "contextShown": "已显示上下文占用条。",
      "contextHidden": "已隐藏上下文占用条。",
      "modeChanged": "已切换权限模式：{mode}。",
      "modeUsage": "用法：/mode normal|acceptEdits|plan|bypass",
      "modelSwitched": "已切换模型：{model}。",
      "modelNotFound": "未找到模型：{model}。",
      "helpList": "可用命令：{commands}",
      "commandFailed": "斜杠命令执行失败。"
    },
    "continuePrefix": "基于以下先前上下文继续：\n\n",
    "prompts": {
      "init": "请在当前工作区创建或更新 AGENTS.md，写入简洁、实用、适合本仓库的协作与开发说明。"
    },
    "petGreeting": "我在，随时可以开始。",
    "statusPanel": {
      "title": "聊天状态",
      "chatId": "聊天 ID",
      "model": "模型",
      "context": "上下文",
      "messages": "消息",
      "tasks": "任务",
      "approval": "权限模式",
      "running": "运行中",
      "pending": "等待中",
      "noChat": "草稿聊天",
      "openTasks": "查看任务",
      "close": "关闭状态",
      "normal": "正常",
      "acceptEdits": "自动接受编辑",
      "plan": "计划",
      "bypass": "跳过审批"
    },
    "mcpPanel": {
      "title": "MCP 服务器",
      "close": "关闭 MCP 状态",
      "loading": "正在检查服务器状态…",
      "retry": "重试",
      "empty": "尚未配置 MCP 服务器",
      "configured": "个已配置",
      "connected": "个已连接",
      "disconnected": "未连接",
      "tools": "个工具",
      "manage": "管理 MCP",
      "loadError": "无法加载 MCP 服务器状态"
    },
    "feedbackPanel": {
      "title": "发送反馈",
      "close": "关闭反馈",
      "placeholder": "这次聊天有哪些地方需要改进？",
      "note": "反馈目前仅保存在此设备。",
      "cancel": "取消",
      "submit": "保存反馈",
      "saved": "反馈已保存。",
      "required": "请先填写简短反馈。",
      "failed": "反馈保存失败。"
    },
    "goalsPanel": {
      "title": "目标",
      "close": "关闭目标",
      "empty": "当前聊天还没有目标。",
      "placeholder": "添加一个要持续追求的目标",
      "add": "添加目标",
      "remove": "删除目标",
      "markDone": "标记完成",
      "markOpen": "恢复进行中",
      "active": "进行中",
      "completed": "已完成",
      "loading": "正在加载计划…",
      "loadFailed": "加载计划失败。",
      "plan": "宿主已核验的计划",
      "revision": "修订",
      "awaitingApproval": "等待你批准",
      "approve": "批准计划",
      "approving": "正在批准…",
      "approved": "已批准",
      "superseded": "已被取代",
      "statusPending": "待办",
      "statusInProgress": "进行中",
      "statusDone": "已完成",
      "statusBlocked": "受阻",
      "statusSkipped": "已跳过",
      "start": "开始该步骤",
      "reopen": "重新打开",
      "block": "标记受阻",
      "skip": "跳过",
      "verified": "宿主已核验证据",
      "doneNeedsEvidence": "只有 agent 能完成步骤：它必须引用一次宿主可核验的工具调用。",
      "legacy": "更早的聊天目标",
      "createFailed": "创建目标失败。",
      "refresh": "刷新计划"
    }
  }
}
