import { registerDynamicTool, unregisterByOrigin } from './toolRegistry.js'
import { CONNECTOR_WRITE_TOOL_NAMES } from '../../shared/connectorWriteTools.js'
export { CONNECTOR_WRITE_TOOL_NAMES } from '../../shared/connectorWriteTools.js'
import { runConnectorWriteOnce } from './connectorIdempotencyService.js'
import {
  appendNotionParagraphs,
  createGithubIssue,
  createGoogleDriveTextFile,
  fetchNotionPage,
  getGoogleDriveFile,
  getGithubFile,
  listSlackChannels,
  listConnectedBrowserApps,
  listMailMessages,
  listQqMailMessages,
  openConnectedBrowserApp,
  readQqMailMessage,
  readMailMessage,
  readSlackChannel,
  searchGoogleDrive,
  searchGithubRepositories,
  searchNotion,
  sendSlackMessage,
  sendQqMailMessage,
  sendMailMessage,
} from './connectorService.js'
import {
  createGoogleCalendarEvent,
  createJiraIssue,
  createLinearIssue,
  createTrelloCard,
  listTrelloCards,
  listGoogleCalendarEvents,
  searchJiraIssues,
  searchLinearIssues,
  updateGoogleCalendarEvent,
  updateJiraIssue,
  updateLinearIssue,
  updateTrelloCard,
} from './projectConnectorService.js'
import {
  createAirtableRecord,
  createAsanaTask,
  createClickupTask,
  createGitlabIssue,
  createMondayItem,
  listAsanaProjectTasks,
  listClickupTasks,
  listAirtableRecords,
  listGitlabIssues,
  listMondayItems,
  updateAirtableRecord,
  updateAsanaTask,
  updateClickupTask,
  updateGitlabIssue,
  updateMondayItem,
} from './workConnectorService.js'
import {
  createConfluencePage,
  createDropboxTextFile,
  createHubspotTicket,
  createOneDriveTextFile,
  createSalesforceRecord,
  createTodoistTask,
  createZendeskTicket,
  listDropboxFiles,
  listHubspotTickets,
  listOneDriveFiles,
  querySalesforceRecords,
  searchConfluencePages,
  searchZendeskTickets,
  updateConfluencePage,
  updateDropboxTextFile,
  updateHubspotTicket,
  updateOneDriveTextFile,
  updateSalesforceRecord,
  updateTodoistTask,
  listTodoistTasks,
  updateZendeskTicket,
} from './businessConnectorService.js'
import {
  appendGoogleSheetRows,
  listDiscordChannels,
  listTeamsChannels,
  readDiscordMessages,
  readGoogleSheetRange,
  readTeamsChannelMessages,
  sendDiscordMessage,
  sendTeamsChannelMessage,
  updateGoogleSheetRange,
} from './collaborationConnectorService.js'

import { CONNECTOR_TOOL_SPECS, CONNECTOR_TOOL_NAMES } from '../utils/connectorToolSpecs.js'
export { CONNECTOR_TOOL_SPECS, CONNECTOR_TOOL_NAMES }

function connectorFailure(error) {
  const statusCode = Number(error?.statusCode) || null
  return {
    ok: false,
    code: error?.code || 'connector_tool_failed',
    error: error?.message || String(error),
    retryable: error?.retryable ?? (!statusCode || statusCode >= 500),
    ...(statusCode ? { statusCode } : {}),
  }
}

function isUncertainWriteOutcome(result) {
  if (result?.ok !== false) return false
  if (['connector_request_timeout', 'connector_request_aborted', 'connector_response_too_large'].includes(result.code)) return true
  return !result.statusCode || result.statusCode >= 500
}

async function executeConnectorToolNow(
  name,
  args = {},
  { userId, fetchImpl, env, mailClient, idempotencyKey, toolCallId } = {},
) {
  if (!userId) return { ok: false, error: 'connector tools require userId' }
  const executionContext = { idempotencyKey, toolCallId }
  try {
    if (name === 'connected_app_list') {
      return { ok: true, apps: listConnectedBrowserApps({ userId, ...executionContext }) }
    }
    if (name === 'connected_app_open') {
      return { ok: true, ...(await openConnectedBrowserApp({ userId, provider: args.provider, ...executionContext })) }
    }
    if (name === 'notion_search') {
      return { ok: true, ...(await searchNotion({ userId, query: args.query, ...executionContext })) }
    }
    if (name === 'notion_fetch_page') {
      return { ok: true, ...(await fetchNotionPage({ userId, pageId: args.pageId, ...executionContext })) }
    }
    if (name === 'notion_append_paragraphs') return { ok: true, ...(await appendNotionParagraphs({ userId, ...args, fetchImpl, ...executionContext })) }
    if (name === 'github_search_repositories') {
      return { ok: true, ...(await searchGithubRepositories({ userId, query: args.query, ...executionContext })) }
    }
    if (name === 'github_get_file') {
      return { ok: true, ...(await getGithubFile({ userId, ...args, fetchImpl, ...executionContext })) }
    }
    if (name === 'github_create_issue') return { ok: true, ...(await createGithubIssue({ userId, ...args, fetchImpl, ...executionContext })) }
    if (name === 'slack_list_channels') {
      return { ok: true, ...(await listSlackChannels({ userId, ...args, fetchImpl, ...executionContext })) }
    }
    if (name === 'slack_read_channel') {
      return { ok: true, ...(await readSlackChannel({ userId, ...args, fetchImpl, ...executionContext })) }
    }
    if (name === 'slack_send_message') return { ok: true, ...(await sendSlackMessage({ userId, ...args, fetchImpl, ...executionContext })) }
    if (name === 'google_drive_search') {
      return { ok: true, ...(await searchGoogleDrive({ userId, ...args, fetchImpl, env, ...executionContext })) }
    }
    if (name === 'google_drive_get_file') {
      return { ok: true, ...(await getGoogleDriveFile({ userId, ...args, fetchImpl, env, ...executionContext })) }
    }
    if (name === 'google_drive_create_text_file') return { ok: true, ...(await createGoogleDriveTextFile({ userId, ...args, fetchImpl, env, ...executionContext })) }
    if (name === 'qq_mail_list_recent') {
      return { ok: true, ...(await listQqMailMessages({ userId, ...args, env, mailClient, ...executionContext })) }
    }
    if (name === 'qq_mail_read') {
      return { ok: true, ...(await readQqMailMessage({ userId, ...args, env, mailClient, ...executionContext })) }
    }
    if (name === 'qq_mail_send') {
      return { ok: true, ...(await sendQqMailMessage({ userId, ...args, env, mailClient, ...executionContext })) }
    }
    if (name === 'mail_list_recent') return { ok: true, ...(await listMailMessages({ userId, ...args, env, mailClient, ...executionContext })) }
    if (name === 'mail_read') return { ok: true, ...(await readMailMessage({ userId, ...args, env, mailClient, ...executionContext })) }
    if (name === 'mail_send') return { ok: true, ...(await sendMailMessage({ userId, ...args, env, mailClient, ...executionContext })) }
    if (name === 'jira_create_issue') return { ok: true, ...(await createJiraIssue({ userId, ...args, fetchImpl })) }
    if (name === 'jira_search_issues') return { ok: true, ...(await searchJiraIssues({ userId, ...args, fetchImpl })) }
    if (name === 'jira_update_issue') return { ok: true, ...(await updateJiraIssue({ userId, ...args, fetchImpl })) }
    if (name === 'linear_create_issue') return { ok: true, ...(await createLinearIssue({ userId, ...args, fetchImpl })) }
    if (name === 'linear_search_issues') return { ok: true, ...(await searchLinearIssues({ userId, ...args, fetchImpl })) }
    if (name === 'linear_update_issue') return { ok: true, ...(await updateLinearIssue({ userId, ...args, fetchImpl })) }
    if (name === 'trello_create_card') return { ok: true, ...(await createTrelloCard({ userId, ...args, fetchImpl })) }
    if (name === 'trello_list_cards') return { ok: true, ...(await listTrelloCards({ userId, ...args, fetchImpl })) }
    if (name === 'trello_update_card') return { ok: true, ...(await updateTrelloCard({ userId, ...args, fetchImpl })) }
    if (name === 'google_calendar_create_event') return { ok: true, ...(await createGoogleCalendarEvent({ userId, ...args, fetchImpl })) }
    if (name === 'google_calendar_list_events') return { ok: true, ...(await listGoogleCalendarEvents({ userId, ...args, fetchImpl })) }
    if (name === 'google_calendar_update_event') return { ok: true, ...(await updateGoogleCalendarEvent({ userId, ...args, fetchImpl })) }
    if (name === 'gitlab_create_issue') return { ok: true, ...(await createGitlabIssue({ userId, ...args, fetchImpl })) }
    if (name === 'gitlab_list_issues') return { ok: true, ...(await listGitlabIssues({ userId, ...args, fetchImpl })) }
    if (name === 'gitlab_update_issue') return { ok: true, ...(await updateGitlabIssue({ userId, ...args, fetchImpl })) }
    if (name === 'asana_create_task') return { ok: true, ...(await createAsanaTask({ userId, ...args, fetchImpl })) }
    if (name === 'asana_list_project_tasks') return { ok: true, ...(await listAsanaProjectTasks({ userId, ...args, fetchImpl })) }
    if (name === 'asana_update_task') return { ok: true, ...(await updateAsanaTask({ userId, ...args, fetchImpl })) }
    if (name === 'clickup_create_task') return { ok: true, ...(await createClickupTask({ userId, ...args, fetchImpl })) }
    if (name === 'clickup_list_tasks') return { ok: true, ...(await listClickupTasks({ userId, ...args, fetchImpl })) }
    if (name === 'clickup_update_task') return { ok: true, ...(await updateClickupTask({ userId, ...args, fetchImpl })) }
    if (name === 'airtable_create_record') return { ok: true, ...(await createAirtableRecord({ userId, ...args, fetchImpl })) }
    if (name === 'airtable_list_records') return { ok: true, ...(await listAirtableRecords({ userId, ...args, fetchImpl })) }
    if (name === 'airtable_update_record') return { ok: true, ...(await updateAirtableRecord({ userId, ...args, fetchImpl })) }
    if (name === 'monday_create_item') return { ok: true, ...(await createMondayItem({ userId, ...args, fetchImpl })) }
    if (name === 'monday_list_items') return { ok: true, ...(await listMondayItems({ userId, ...args, fetchImpl })) }
    if (name === 'monday_update_item') return { ok: true, ...(await updateMondayItem({ userId, ...args, fetchImpl })) }
    if (name === 'hubspot_create_ticket') return { ok: true, ...(await createHubspotTicket({ userId, ...args, fetchImpl })) }
    if (name === 'hubspot_list_tickets') return { ok: true, ...(await listHubspotTickets({ userId, ...args, fetchImpl })) }
    if (name === 'hubspot_update_ticket') return { ok: true, ...(await updateHubspotTicket({ userId, ...args, fetchImpl })) }
    if (name === 'zendesk_create_ticket') return { ok: true, ...(await createZendeskTicket({ userId, ...args, fetchImpl })) }
    if (name === 'zendesk_search_tickets') return { ok: true, ...(await searchZendeskTickets({ userId, ...args, fetchImpl })) }
    if (name === 'zendesk_update_ticket') return { ok: true, ...(await updateZendeskTicket({ userId, ...args, fetchImpl })) }
    if (name === 'todoist_create_task') return { ok: true, ...(await createTodoistTask({ userId, ...args, fetchImpl })) }
    if (name === 'todoist_list_tasks') return { ok: true, ...(await listTodoistTasks({ userId, ...args, fetchImpl })) }
    if (name === 'todoist_update_task') return { ok: true, ...(await updateTodoistTask({ userId, ...args, fetchImpl })) }
    if (name === 'dropbox_create_text_file') return { ok: true, ...(await createDropboxTextFile({ userId, ...args, fetchImpl })) }
    if (name === 'dropbox_list_files') return { ok: true, ...(await listDropboxFiles({ userId, ...args, fetchImpl })) }
    if (name === 'dropbox_update_text_file') return { ok: true, ...(await updateDropboxTextFile({ userId, ...args, fetchImpl })) }
    if (name === 'onedrive_create_text_file') return { ok: true, ...(await createOneDriveTextFile({ userId, ...args, fetchImpl })) }
    if (name === 'onedrive_list_files') return { ok: true, ...(await listOneDriveFiles({ userId, ...args, fetchImpl })) }
    if (name === 'onedrive_update_text_file') return { ok: true, ...(await updateOneDriveTextFile({ userId, ...args, fetchImpl })) }
    if (name === 'confluence_create_page') return { ok: true, ...(await createConfluencePage({ userId, ...args, fetchImpl })) }
    if (name === 'confluence_search_pages') return { ok: true, ...(await searchConfluencePages({ userId, ...args, fetchImpl })) }
    if (name === 'confluence_update_page') return { ok: true, ...(await updateConfluencePage({ userId, ...args, fetchImpl })) }
    if (name === 'salesforce_create_record') return { ok: true, ...(await createSalesforceRecord({ userId, ...args, fetchImpl })) }
    if (name === 'salesforce_query_records') return { ok: true, ...(await querySalesforceRecords({ userId, ...args, fetchImpl })) }
    if (name === 'salesforce_update_record') return { ok: true, ...(await updateSalesforceRecord({ userId, ...args, fetchImpl })) }
    if (name === 'discord_send_message') return { ok: true, ...(await sendDiscordMessage({ userId, ...args, fetchImpl })) }
    if (name === 'discord_list_channels') return { ok: true, ...(await listDiscordChannels({ userId, ...args, fetchImpl })) }
    if (name === 'discord_read_messages') return { ok: true, ...(await readDiscordMessages({ userId, ...args, fetchImpl })) }
    if (name === 'microsoft_teams_send_channel_message') return { ok: true, ...(await sendTeamsChannelMessage({ userId, ...args, fetchImpl })) }
    if (name === 'microsoft_teams_list_channels') return { ok: true, ...(await listTeamsChannels({ userId, ...args, fetchImpl })) }
    if (name === 'microsoft_teams_read_channel_messages') return { ok: true, ...(await readTeamsChannelMessages({ userId, ...args, fetchImpl })) }
    if (name === 'google_sheets_read_range') return { ok: true, ...(await readGoogleSheetRange({ userId, ...args, fetchImpl })) }
    if (name === 'google_sheets_append_rows') return { ok: true, ...(await appendGoogleSheetRows({ userId, ...args, fetchImpl })) }
    if (name === 'google_sheets_update_range') return { ok: true, ...(await updateGoogleSheetRange({ userId, ...args, fetchImpl })) }
    return { ok: false, error: `unknown connector tool: ${name}` }
  } catch (error) {
    return connectorFailure(error)
  }
}

export async function executeConnectorTool(name, args = {}, context = {}) {
  if (!context.userId) return { ok: false, error: 'connector tools require userId' }
  if (!CONNECTOR_WRITE_TOOL_NAMES.includes(name) || !context.idempotencyKey) {
    return executeConnectorToolNow(name, args, context)
  }
  return runConnectorWriteOnce({
    userId: context.userId,
    toolName: name,
    args,
    idempotencyKey: context.idempotencyKey,
    execute: async () => {
      const result = await executeConnectorToolNow(name, args, context)
      if (!isUncertainWriteOutcome(result)) return result
      return {
        ...result,
        code: 'connector_write_outcome_unknown',
        originalCode: result.code,
        retryable: false,
        requiresUserVerification: true,
        hint: 'Verify the provider state before creating a new request or using a new idempotency key.',
      }
    },
  })
}

export function registerConnectorTools() {
  unregisterByOrigin('connector')
  for (const spec of CONNECTOR_TOOL_SPECS) {
    const name = spec.function.name
    registerDynamicTool({
      name,
      origin: 'connector',
      source: name.split('_')[0],
      metadata: { riskClass: CONNECTOR_WRITE_TOOL_NAMES.includes(name) ? 'external' : 'read' },
      spec,
      exec: (args, context) => executeConnectorTool(name, args, context),
    })
  }
}
