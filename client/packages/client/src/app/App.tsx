import { Route, RouterProvider, Routes, createBrowserRouter } from 'react-router'
import { registerServiceWorker } from '../modules/push/registerServiceWorker'
import { QueryClientProvider, useQuery, useQueryClient } from '@tanstack/react-query'
import { lazy, Suspense, useEffect, useLayoutEffect, type ComponentType, type ReactNode } from 'react'
import { watchUserInput } from '@penfii/api-client'
import { useLocation } from 'react-router'
import { I18nProvider, useI18n } from '../i18n/I18nProvider'
import { LoginPage } from '../pages/LoginPage'
import { NotFoundState } from '../ui/NotFoundState'
import { RenderBoundary, RenderFailure } from '../ui/RenderBoundary'
import '../styles.css'
import { queryClient } from '../data/queryClient'
import { OfflineWrites } from './offlineWrites'
import { NoticeHost } from '../design/notices'
import { RequireAuth } from './RequireAuth'
import { clearSessionExpired } from './sessionExpiry'
import { adoptUser } from './userBoundary'
import { useRefusalNotice } from './useRefusalNotice'
import { useSessionEnd } from './useSessionEnd'
import { confirmProviderLogin } from '../modules/identity/confirmLogin'
import { queries } from '../data/queries'
import { MediaViewerHost } from '../modules/files/mediaViewer'
import { followSystemTheme } from '../design/theme'
import { ResponsiveShell } from '../shell/ResponsiveShell'
import { InsecureContextNotice, isSecureBrowserContext } from './InsecureContextNotice'
import { preloadable } from './preloadable'
import { tracked } from './screenLoads'
import { ScreenLoading } from './ScreenLoading'
import { withTexts } from '../i18n/withTexts'
import { SettingsHost } from './SettingsHost'
import { SettingsBoundary } from '../shell/settings/SettingsBoundary'
import { watchOwnWrites } from '../data/ownWrites'
import { stepBeforeLinkedHistory } from '../modules/history/historyAddress'

/** A page loaded on first visit, so the first screen does not wait for every other page. */
function page<M>(load: () => Promise<M>, name: keyof M) {
  const counted = tracked(load)
  return lazy(async () => ({ default: (await counted())[name] as ComponentType }))
}

/** A page whose texts are not in the first load: they are asked for together with its code (`withTexts`). */
function textPage<M>(load: () => Promise<M>, name: keyof M) {
  return page(withTexts(load, name), name)
}

const InvitePage = page(() => import('../pages/InvitePage'), 'InvitePage')
const ForgotPasswordPage = textPage(() => import('../pages/PasswordResetPage'), 'ForgotPasswordPage')
const ResetPasswordPage = textPage(() => import('../pages/PasswordResetPage'), 'ResetPasswordPage')
const ConfirmEmailPage = textPage(() => import('../pages/PasswordResetPage'), 'ConfirmEmailPage')
const AccountPage = textPage(() => import('../pages/AccountPage'), 'AccountPage')
const AutomationScreen = textPage(() => import('../modules/automation/AutomationScreen'), 'AutomationScreen')
const RecentPage = textPage(() => import('../modules/recent/RecentPage'), 'RecentPage')
const SettingsPage = textPage(() => import('../pages/AccountPage'), 'SettingsPage')
const AdminPage = textPage(() => import('../pages/AdminPage'), 'AdminPage')
const ConsentPage = page(() => import('../pages/ConsentPage'), 'ConsentPage')
const ChatHomePage = textPage(() => import('../pages/ChatHomePage'), 'ChatHomePage')
const ReauthStale = textPage(() => import('../modules/identity/ReauthStale'), 'ReauthStale')
const loadHomePage = tracked(() => import('../pages/HomePage'))
const HomePage = preloadable(loadHomePage, 'HomePage')
const PendingDmPage = textPage(() => import('../pages/PendingDmPage'), 'PendingDmPage')
const DocsScreen = textPage(() => import('../modules/docs/DocsScreen'), 'DocsScreen')
const InboxPage = textPage(() => import('../modules/attention/InboxPage'), 'InboxPage')
const TicketKeyRoute = textPage(() => import('../modules/work/TicketKeyRoute'), 'TicketKeyRoute')
const TicketLinkRoute = textPage(() => import('../modules/work/TicketKeyRoute'), 'TicketLinkRoute')
const ProjectsPage = textPage(() => import('../pages/ProjectsPage'), 'ProjectsPage')
const ProjectChannelPage = textPage(() => import('../pages/ProjectsPage'), 'ProjectChannelPage')
const MyWorkPage = textPage(() => import('../modules/personal/WorkPages'), 'MyWorkPage')
const TeamWorkPage = textPage(() => import('../modules/personal/WorkPages'), 'TeamWorkPage')
const DraftsPage = textPage(() => import('../modules/personal/DraftsPage'), 'DraftsPage')
const SavedPageRoute = page(() => import('../modules/personal/SavedRoute'), 'SavedPageRoute')
const OrganizationPage = textPage(() => import('../pages/OrganizationPage'), 'OrganizationPage')
const TeamsPage = textPage(() => import('../pages/TeamsPage'), 'TeamsPage')
const SearchPage = textPage(() => import('../modules/search/SearchPage'), 'SearchPage')
const ConversationFrame = textPage(() => import('../pages/SpacePage'), 'ConversationFrame')
const WorkspacesPage = page(() => import('../pages/WorkspacesPage'), 'WorkspacesPage')
const WorkspaceNotFoundPage = page(() => import('../pages/WorkspaceNotFoundPage'), 'WorkspaceNotFoundPage')
const SettingsModal = preloadable(() => import('../shell/settings/SettingsModal'), 'SettingsModal')
/** What a settings address needs above the phone size: the modal, and the workspace home drawn behind it when it was entered directly. */
function preloadSettingsModal() {
  void SettingsModal.preload()
  void HomePage.preload()
}

function Loading() {
  const { t } = useI18n()
  return <p className="hint" role="status">{t('loading')}</p>
}


function AuthBridge() {
  // Read only: whoever the session probe says is signed in. A different person than before drops the earlier person's saved state.
  const me = useQuery({ ...queries.me(), enabled: false })
  const userId = me.data?.id
  // Input on this page tells the API client when its requests are a person's and when they are the page's own (see `watchUserInput`).
  useEffect(() => watchUserInput(window), [])
  useEffect(() => {
    if (!userId) return
    adoptUser(userId)
    // Signed in again (by any method): the session lives, and leaving a draft asks again.
    clearSessionExpired()
    void confirmProviderLogin()
  }, [userId])
  useSessionEnd()
  useRefusalNotice()
  // Every write of this page is marked, so the Project socket's echo of it does not read the same again.
  const queryClient = useQueryClient()
  useEffect(() => watchOwnWrites(queryClient), [queryClient])
  return null
}

function ThemeSync() {
  useLayoutEffect(() => followSystemTheme(), [])
  return null
}

function Shell({ section, children }: { section: 'home' | 'inbox' | 'chat' | 'projects' | 'docs' | 'teams' | 'search' | 'settings'; children: ReactNode }) {
  const location = useLocation()
  return (
    <RequireAuth>
      <ResponsiveShell section={section}>
        <RenderBoundary resetKey={location.pathname}>
          <Suspense fallback={<Loading />}>{children}</Suspense>
        </RenderBoundary>
      </ResponsiveShell>
    </RequireAuth>
  )
}

/** Loads the notice of a refused provider reauthentication only for an address that carries one. */
function ReauthReturn() {
  if (new URLSearchParams(useLocation().search).get('auth_error') !== 'reauth_stale') return null
  return <Suspense fallback={null}><ReauthStale /></Suspense>
}

/** Every route of the app. */
function AppRoutes() {
  return (
    <>
      <AuthBridge />
      <ReauthReturn />
      <Suspense fallback={<Loading />}>
        <SettingsHost preloadModal={preloadSettingsModal} renderModal={(workspaceId) => <SettingsBoundary workspaceId={workspaceId}><RequireAuth><SettingsModal workspaceId={workspaceId} /></RequireAuth></SettingsBoundary>}>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/invite/:token" element={<InvitePage />} />
          <Route path="/forgot-password" element={<ForgotPasswordPage />} />
          <Route path="/reset-password" element={<ResetPasswordPage />} />
          <Route path="/confirm-email" element={<ConfirmEmailPage />} />
          <Route path="/consent" element={<RequireAuth><ConsentPage /></RequireAuth>} />
          <Route path="/" element={<RequireAuth><WorkspacesPage /></RequireAuth>} />
          <Route path="/account" element={<RequireAuth><AccountPage /></RequireAuth>} />
          {/* The address an Automation rule writes for a Ticket ({{ticket.url}}); it names no workspace. */}
          <Route path="/t/:key" element={<RequireAuth><TicketLinkRoute /></RequireAuth>} />
          <Route path="/w/:workspaceId" element={<Shell section="home"><HomePage /></Shell>} />
          <Route path="/w/:workspaceId/inbox" element={<Shell section="inbox"><InboxPage /></Shell>} />
          <Route path="/w/:workspaceId/chat" element={<Shell section="chat"><ChatHomePage /></Shell>} />
          <Route path="/w/:workspaceId/dm/new" element={<Shell section="chat"><PendingDmPage /></Shell>} />
          <Route path="/w/:workspaceId/c/:conversationId" element={<Shell section="chat"><ConversationFrame /></Shell>} />
          <Route path="/w/:workspaceId/c/:conversationId/t/:rootId" element={<Shell section="chat"><ConversationFrame /></Shell>} />
          <Route path="/w/:workspaceId/projects" element={<Shell section="projects"><ProjectsPage /></Shell>} />
          <Route path="/w/:workspaceId/projects/:projectId" element={<Shell section="projects"><ProjectsPage /></Shell>} />
          <Route path="/w/:workspaceId/projects/:projectId/chat/:conversationId" element={<Shell section="projects"><ProjectChannelPage /></Shell>} />
          <Route path="/w/:workspaceId/projects/:projectId/chat/:conversationId/t/:rootId" element={<Shell section="projects"><ProjectChannelPage /></Shell>} />
          <Route path="/w/:workspaceId/projects/:projectId/:view" element={<Shell section="projects"><ProjectsPage /></Shell>} />
          <Route path="/w/:workspaceId/tickets/:key" element={<Shell section="projects"><TicketKeyRoute /></Shell>} />
          <Route path="/w/:workspaceId/my-work" element={<Shell section="projects"><MyWorkPage /></Shell>} />
          <Route path="/w/:workspaceId/teams/:teamId" element={<Shell section="projects"><TeamWorkPage /></Shell>} />
          <Route path="/w/:workspaceId/recent" element={<Shell section="home"><RecentPage /></Shell>} />
          <Route path="/w/:workspaceId/saved" element={<Shell section="inbox"><SavedPageRoute /></Shell>} />
          <Route path="/w/:workspaceId/drafts" element={<Shell section="inbox"><DraftsPage /></Shell>} />
          <Route path="/w/:workspaceId/docs" element={<Shell section="docs"><DocsScreen /></Shell>} />
          <Route path="/w/:workspaceId/directory" element={<Shell section="teams"><TeamsPage /></Shell>} />
          <Route path="/w/:workspaceId/directory/members" element={<Shell section="teams"><TeamsPage /></Shell>} />
          <Route path="/w/:workspaceId/directory/teams" element={<Shell section="teams"><TeamsPage /></Shell>} />
          <Route path="/w/:workspaceId/directory/teams/:teamId" element={<Shell section="teams"><TeamsPage /></Shell>} />
          <Route path="/w/:workspaceId/search" element={<Shell section="search"><SearchPage /></Shell>} />
          <Route path="/w/:workspaceId/automation" element={<Shell section="settings"><AutomationScreen /></Shell>} />
          <Route path="/w/:workspaceId/automation/:ruleId" element={<Shell section="settings"><AutomationScreen /></Shell>} />
          <Route path="/w/:workspaceId/settings" element={<Shell section="settings"><SettingsPage /></Shell>} />
          <Route path="/w/:workspaceId/settings/account" element={<Shell section="settings"><SettingsPage /></Shell>} />
          <Route path="/w/:workspaceId/settings/notifications" element={<Shell section="settings"><SettingsPage /></Shell>} />
          <Route path="/w/:workspaceId/settings/appearance" element={<Shell section="settings"><SettingsPage /></Shell>} />
          <Route path="/w/:workspaceId/settings/recent" element={<Shell section="settings"><SettingsPage /></Shell>} />
          <Route path="/w/:workspaceId/settings/apps" element={<Shell section="settings"><SettingsPage /></Shell>} />
          <Route path="/w/:workspaceId/settings/space-trash" element={<Shell section="settings"><SettingsPage /></Shell>} />
          <Route path="/w/:workspaceId/settings/admin" element={<Shell section="settings"><AdminPage /></Shell>} />
          <Route path="/w/:workspaceId/settings/admin/:section" element={<Shell section="settings"><AdminPage /></Shell>} />
          <Route path="/w/:workspaceId/directory/organizations/:organizationId" element={<Shell section="search"><OrganizationPage /></Shell>} />
          {/* An unknown address inside a workspace keeps the workspace's frame (L19). */}
          <Route path="/w/:workspaceId/*" element={<Shell section="home"><WorkspaceNotFoundPage /></Shell>} />
          <Route path="*" element={<NotFoundState escape />} />
        </Routes>
        </SettingsHost>
      </Suspense>
    </>
  )
}

// A data router, so that a page holding unsaved work can ask to be told before any navigation (links,
// buttons, back and forward) leaves it. All routing stays in `AppRoutes`.
// Before the router reads the address (PFI-347).
stepBeforeLinkedHistory()
const router = createBrowserRouter([{ path: '*', element: <AppRoutes />, errorElement: <RenderFailure /> }])

/** The app proper. It is mounted only where the browser offers a secure context (see `App`). */
function SecureApp() {
  useEffect(() => registerServiceWorker(), [])
  return (
    <I18nProvider>
      <ThemeSync />
      <OfflineWrites />
      <ScreenLoading />
      <NoticeHost />
      <MediaViewerHost />
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>
    </I18nProvider>
  )
}

/**
 * Penfii needs a secure context (HTTPS, or localhost/loopback). Anywhere else nothing of the app starts:
 * no session probe, no service worker, no request, only the notice that says how to connect.
 */
export function App() {
  if (!isSecureBrowserContext()) {
    return (
      <I18nProvider>
        <InsecureContextNotice />
      </I18nProvider>
    )
  }
  return <SecureApp />
}
