import { WORKBENCH_TOOLS, shortcutLabelFor } from '../../../lib/workbenchShortcuts.js'
import ToolIconTile from './ToolIconTile.jsx'
import { TOOL_GLYPHS } from './workbenchToolGlyphs.js'

/**
 * The panel's front door: one row per tool, with the key that reaches it.
 *
 * What the reader sees when the panel opens before any tool was chosen. Each
 * row says both what the tool is and how to reach it again — the shortcut text
 * comes from the same definitions the rail tooltip and the key handler use, so
 * a chip never promises a key nobody bound.
 *
 * The panel can be squeezed by a narrow window, so the rows give way in a fixed
 * order: the tool name ellipsizes before the key chip is clipped, because the
 * name is recoverable from the icon and the tooltip while the key is not.
 *
 * The conversation diff is a panel tab. Repository-wide Git stays on its page.
 */
const DETAILS = { files: 'entryFiles', browser: 'entryBrowser', terminal: 'entryTerminal', diff: 'entryDiff' }

export default function WorkbenchEntry({ contributedTabs = [], onTabChange, t }) {
  // Every tool is a tab of this panel. The browser and the terminal used to be
  // handed to the dock instead, which meant the same two surfaces existed twice
  // — once here and once there — and choosing one moved the reader out of the
  // panel they had just opened.
  return (
    <section className="flex min-h-0 flex-1 flex-col justify-center gap-1 px-4" data-testid="workbench-entry">
      <div className="studio-entry-heading">
        <h3>{t('workbench.entryHeading')}</h3>
        <p>{t('workbench.entrySubtitle')}</p>
      </div>
      {WORKBENCH_TOOLS.map((tool) => {
        const Icon = TOOL_GLYPHS[tool.id]
        const shortcut = shortcutLabelFor(tool)
        return (
          <button
            key={tool.id}
            type="button"
            data-testid="workbench-entry-row"
            data-tool={tool.id}
            onClick={() => onTabChange?.(tool.id)}
            className="group flex items-center gap-3 rounded-card px-3 py-3 text-left text-sm text-ink-soft transition-colors hover:bg-ink/[0.05] hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/30"
          >
            <ToolIconTile icon={Icon} toolId={tool.id} />
            <span className="min-w-0 flex-1 truncate">{t(tool.labelKey)}
              <small className="studio-entry-detail">{t('workbench.' + DETAILS[tool.id])}</small>
            </span>
            {shortcut && (
              <kbd className="workbench-entry-key shrink-0 rounded-md border border-ink/10 bg-paper-2/70 px-1.5 py-0.5 font-mono text-xs text-ink-fade shadow-sm" data-testid="workbench-entry-shortcut">
                {shortcut}
              </kbd>
            )}
          </button>
        )
      })}
      {contributedTabs.map((contribution) => (
        <button
          key={contribution.key}
          type="button"
          data-testid={`workbench-tool-${contribution.tabId}`}
          data-tool={contribution.tabId}
          data-ui-plugin={contribution.pluginId}
          onClick={() => onTabChange?.(contribution.tabId)}
          className="group flex items-center gap-3 rounded-card px-3 py-3 text-left text-sm text-ink-soft transition-colors hover:bg-ink/[0.05] hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/30"
        >
          <ToolIconTile icon={contribution.icon} toolId="fallback" />
          <span className="min-w-0 flex-1 truncate">{contribution.labelKey ? t(contribution.labelKey) : contribution.label}</span>
        </button>
      ))}
    </section>
  )
}
