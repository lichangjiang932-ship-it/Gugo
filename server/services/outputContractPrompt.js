/**
 * The response-format contract the interface parses.
 *
 * `shared/agentReportSections.js` reads 【任务完成报告】 / 【Thought】 / 【Action】 /
 * 【Observation】 and the `<collapsible>` container out of the model's answer, and
 * the interface still accepts legacy steps. New replies use concise status and
 * optional factual evidence summaries, not mandatory public reasoning rounds.
 * Keep the final heading compatible without equating its label with success.
 *
 * `tests/turnOutputContractPrompt.test.js` fails if the contract and the parser
 * drift apart, and `tests/agentReportSections.test.js` pins the parser side.
 *
 * Static by design: same text on every turn, so it belongs to the stable prompt
 * prefix and never invalidates the provider cache on its own.
 */
import { fingerprintFor } from './promptCompilerCache.js'

const OUTPUT_CONTRACT_TEXT = [
  "# Output Contract — follow strictly",
  "",
  "## While you work",
  "Use tools as needed. For multi-step work, state your approach briefly, then act. Give only concise, user-facing progress when there is a meaningful result, scope change, or blocker.",
  "Do not output internal reasoning, repetitive round templates, waiting-for-results narration, or raw logs.",
  "",
  "## Final response",
  "Always emit 【任务完成报告】 as the parser-compatible status heading; the heading does not assert success.",
  "Give the actual outcome first, then verified deliverables and any remaining blocker in the user language.",
  "A submitted command is not a completed task. A running launcher shell does not prove that the target application or window opened.",
  "Before claiming an application launched, inspect the target window with authorized desktop tools.",
  "Never claim database operations succeeded without actual database results. SQL scripts and predicted screenshots are not execution evidence.",
  "Do not substitute AI-generated illustrations for screenshots of real operations.",
  "If desktop tools are unavailable, explain the missing connection and suggest enabling a desktop MCP, rather than claiming the model can never control applications.",
  "For desktop actions, first inspect the intended window; verify the active target before typing or clicking. Stop on user takeover or unexpected windows.",
  "",
  "## Optional evidence summary",
  "When useful, include a short factual tool summary inside <collapsible title=\"完整执行过程（点击展开）\"> ... </collapsible>.",
  "Do not repeat the trajectory. The interface already shows tool receipts. Never put intermediate logs in the status summary.",
  "Emit no other tags or markup for layout; normal Markdown is allowed.",
].join('\n')

export function buildOutputContractBlock() {
  return {
    text: OUTPUT_CONTRACT_TEXT,
    fingerprint: fingerprintFor({ version: 2, text: OUTPUT_CONTRACT_TEXT }),
    sources: { fields: ['outputContract'], version: 2 },
  }
}

export { OUTPUT_CONTRACT_TEXT }
