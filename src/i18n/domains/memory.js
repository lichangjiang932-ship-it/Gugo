const translations = {
  "zh": {
    "workspace": "限定项目",
    "allProjects": "所有项目",
    "unbound": "不限项目",
    "workspaceHint": "仅在选择此项目时自动引用。绑定目录不会授予文件访问权限。",
    "unboundHint": "此记忆可在不同项目中引用。选定项目后可限制使用范围。",
    "skillProposalBadge": "技能候选",
    "skillProposalHint": "这是经验日志抽象出的技能候选；装成技能后才会在对话里可选。",
    "skillInstall": "装成技能",
    "skillInstalling": "正在安装…",
    "skillInstalled": "已装成技能：{id}",
    "skillInstallFailed": "装成技能失败：{reason}",
    "title": "记忆中心",
    "subtitle": "按项目和助手管理长期记忆，在相关对话中引用。",
    "add": "新增",
    "all": "全部",
    "allAgents": "所有 agent",
    "globalOnly": "仅全局",
    "agentOnly": "仅 {name}",
    "search": "搜索标题、内容或项目…",
    "loading": "加载中…",
    "empty": "还没有记忆，点击「新增」开始。",
    "selectHint": "选择一条记忆查看详情，或点「新增」创建。",
    "editTitle": "编辑记忆",
    "newTitle": "新建记忆",
    "close": "关闭",
    "type": "类型",
    "titleLabel": "标题",
    "titlePlaceholder": "一句话描述这条记忆",
    "bodyLabel": "内容 (markdown)",
    "bodyPlaceholder": "比如：\n用户偏好用 TypeScript + Vite，不喜欢冗长注释。\n相关：[[design-style]]",
    "linkHint": "支持 [[slug]] 形式链接其他记忆",
    "pinned": "置顶（优先注入到模型上下文）",
    "bindAgent": "绑定到 agent",
    "globalAgent": "全局（所有 agent 可见）",
    "current": "（当前）",
    "agentHint": "助手与项目范围同时生效。选择全局不会解除项目限制。",
    "saving": "保存中…",
    "save": "保存",
    "delete": "删除",
    "confirmDelete": "删除这条记忆？此操作不可撤销。",
    "loadFailed": "加载失败",
    "saveFailed": "保存失败",
    "deleteFailed": "删除失败",
    "types": {
      "user": [
        "用户",
        "关于用户的长期事实（角色、偏好）"
      ],
      "feedback": [
        "反馈",
        "校正过的工作方式，下次重复"
      ],
      "project": [
        "项目",
        "项目背景、约束、决策"
      ],
      "reference": [
        "引用",
        "用户指定要记住的资料片段"
      ]
    }
  },
  "en": {
    "workspace": "Project scope",
    "allProjects": "All projects",
    "unbound": "Any project",
    "workspaceHint": "Automatically recalled only when this project is selected. This does not grant file access.",
    "unboundHint": "This memory can be recalled across projects. Select a project to limit its scope.",
    "skillProposalBadge": "Skill proposal",
    "skillProposalHint": "A skill proposed by the experience pipeline. It becomes selectable in a conversation only after you install it.",
    "skillInstall": "Install as a skill",
    "skillInstalling": "Installing…",
    "skillInstalled": "Installed as skill: {id}",
    "skillInstallFailed": "Could not install the skill: {reason}",
    "title": "Memory",
    "subtitle": "Organize long-term notes by project and agent for use in relevant conversations.",
    "add": "Add",
    "all": "All",
    "allAgents": "All agents",
    "globalOnly": "Global only",
    "agentOnly": "{name} only",
    "search": "Search title, content or project…",
    "loading": "Loading…",
    "empty": "No memories yet. Select Add to create one.",
    "selectHint": "Select a memory or choose Add to create one.",
    "editTitle": "Edit memory",
    "newTitle": "New memory",
    "close": "Close",
    "type": "Type",
    "titleLabel": "Title",
    "titlePlaceholder": "Describe this memory in one sentence",
    "bodyLabel": "Content (Markdown)",
    "bodyPlaceholder": "Example:\nThe user prefers TypeScript + Vite and concise comments.\nRelated: [[design-style]]",
    "linkHint": "Use [[slug]] to link another memory",
    "pinned": "Pin (inject into model context first)",
    "bindAgent": "Bind to agent",
    "globalAgent": "Global (visible to all agents)",
    "current": " (current)",
    "agentHint": "Agent and project scope both apply. Choosing all agents keeps the project restriction.",
    "saving": "Saving…",
    "save": "Save",
    "delete": "Delete",
    "confirmDelete": "Delete this memory? This cannot be undone.",
    "loadFailed": "Failed to load",
    "saveFailed": "Failed to save",
    "deleteFailed": "Failed to delete",
    "types": {
      "user": [
        "User",
        "Long-term facts about the user, role, and preferences"
      ],
      "feedback": [
        "Feedback",
        "Corrected working patterns to repeat next time"
      ],
      "project": [
        "Project",
        "Project background, constraints, and decisions"
      ],
      "reference": [
        "Reference",
        "Material the user explicitly asked to remember"
      ]
    }
  }
}

export default translations
