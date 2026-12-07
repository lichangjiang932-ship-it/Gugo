import { Suspense, lazy } from 'react'
import { Routes, Route, Navigate, useSearchParams } from './lib/router.jsx'

import { Skeleton } from './components/ui/LoadingState.jsx'
import ErrorBoundary from './components/ErrorBoundary'
import AppLayout from './components/AppLayout.jsx'
import RouteErrorBoundary from './components/RouteErrorBoundary.jsx'
import { I18nProvider, useT } from './i18n/I18nProvider.jsx'
import { ActiveAgentProvider } from './agents/ActiveAgentProvider.jsx'
import RequireAuth from './components/RequireAuth'
import SessionSearchModal from './components/SessionSearchModal'
import { ToastProvider } from './components/Toast.jsx'
import PreviewBanner from './components/PreviewBanner.jsx'
import StoragePersistenceNotice from './components/StoragePersistenceNotice.jsx'
import CommandPalette from './components/CommandPalette.jsx'
import DesktopPetGlobalSync from './components/DesktopPetGlobalSync.jsx'
import GlobalApprovalOverlay from './components/GlobalApprovalOverlay.jsx'
import './plugins/firstPartyUiContributions.js'
import { UiContributionRenderer, useUiContributions } from './plugins/uiContributionRegistry.js'

const ChatSplit = lazy(() => import('./pages/ChatSplit'))
const SkillsMarket = lazy(() => import('./pages/SkillsMarket'))
const PermissionsDashboard = lazy(() => import('./pages/PermissionsDashboard'))
const ApprovalsInbox = lazy(() => import('./pages/ApprovalsInbox'))
const TaskRunPanel = lazy(() => import('./pages/TaskRunPanel'))
const HistoryView = lazy(() => import('./pages/HistoryView'))
const SettingsView = lazy(() => import('./pages/SettingsView'))
const MemoryView = lazy(() => import('./pages/MemoryView'))
const GitWorkbenchView = lazy(() => import('./pages/GitWorkbenchView'))
const DeskView = lazy(() => import('./pages/DeskView'))
const AgentList = lazy(() => import('./pages/AgentList'))
const ChannelsPage = lazy(() => import('./pages/ChannelsPage'))
const AccessView = lazy(() => import('./pages/AccessView'))

function Fallback() {
  const { t } = useT()
  return (
    <div className="min-h-screen flex flex-col items-center justify-center gap-4 text-ink-fade" role="status" aria-label={t('memory.loading')}>
      <div className="flex w-48 flex-col gap-3" aria-hidden="true"><Skeleton className="h-5 w-32" /><Skeleton className="h-3 w-full" /><Skeleton className="h-3 w-40" /></div>
      <span className="text-sm tracking-wide">{t('memory.loading')}</span>
    </div>
  )
}

function RoutedTaskRunPanel() {
  const [searchParams] = useSearchParams()
  return <TaskRunPanel key={searchParams.get('job') || ''} />
}

function ContributedRoute({ contribution }) {
  const { t } = useT()
  const content = (
    <UiContributionRenderer
      contribution={contribution}
      context={contribution.componentProps || {}}
      fallback={<div role="alert" className="p-6 text-sm text-danger">{t('errors.unknown')}</div>}
    />
  )
  return contribution.requiresAuth ? <RequireAuth>{content}</RequireAuth> : content
}

function PageErrorFallbackShell({ children }) {
  return (
    <AppLayout className="flex h-screen min-w-0 overflow-hidden bg-paper">
      <div className="min-w-0 flex-1 overflow-auto">{children}</div>
    </AppLayout>
  )
}

function App() {
  const contributedRoutes = useUiContributions('route')
  return (
    <I18nProvider>
    <ToastProvider>
    <ActiveAgentProvider>
    <ErrorBoundary>
      <StoragePersistenceNotice />
      <DesktopPetGlobalSync />
      <GlobalApprovalOverlay />
      <CommandPalette />
      <SessionSearchModal />
      <Suspense fallback={<Fallback />}>
        {/* Not a landmark: each page owns its own `<main>`, and a page's main
            sits beside the navigation rail rather than around it. Wrapping the
            routes here put a second `<main>` outside the page's — two nested
            landmarks, of which a reader only ever sees one — and put the rail
            inside it as well. */}
        <div>
          <PreviewBanner />
          <RouteErrorBoundary fallbackWrapper={PageErrorFallbackShell}>
          <Routes>
          <Route path="/" element={<Navigate to="/chat" replace />} />
          <Route path="/chat" element={<ChatSplit />} />
          <Route path="/skills" element={<RequireAuth><SkillsMarket /></RequireAuth>} />
          <Route path="/permissions" element={<RequireAuth><PermissionsDashboard /></RequireAuth>} />
          <Route path="/approvals" element={<RequireAuth><ApprovalsInbox /></RequireAuth>} />
          <Route path="/task" element={<RequireAuth><RoutedTaskRunPanel /></RequireAuth>} />
          <Route path="/tasks" element={<RequireAuth><RoutedTaskRunPanel /></RequireAuth>} />
          <Route path="/history" element={<RequireAuth><HistoryView /></RequireAuth>} />
          <Route path="/settings" element={<RequireAuth><SettingsView /></RequireAuth>} />
          <Route path="/memory" element={<RequireAuth><MemoryView /></RequireAuth>} />
          <Route path="/git" element={<RequireAuth><GitWorkbenchView /></RequireAuth>} />
          <Route path="/desk" element={<RequireAuth><DeskView /></RequireAuth>} />
          <Route path="/agents" element={<RequireAuth><AgentList /></RequireAuth>} />
          <Route path="/channels" element={<RequireAuth><ChannelsPage /></RequireAuth>} />
          <Route path="/access" element={<RequireAuth><AccessView /></RequireAuth>} />
          {contributedRoutes.map((contribution) => (
            <Route
              key={contribution.key}
              path={contribution.path}
              element={<ContributedRoute contribution={contribution} />}
            />
          ))}

          <Route path="/login" element={<Navigate to="/chat" replace />} />
          <Route path="*" element={<Navigate to="/chat" replace />} />
        </Routes>
          </RouteErrorBoundary>
        </div>
      </Suspense>
    </ErrorBoundary>
    </ActiveAgentProvider>
    </ToastProvider>
    </I18nProvider>
  )
}

export default App
