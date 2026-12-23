import { useQuery } from '@tanstack/react-query'
import { Link, useParams } from 'react-router'
import type { ScopedTicket } from '@penfii/contracts'
import { formatMessageTime } from '../format'
import { QueryError } from '../ui/QueryError'
import { useI18n } from '../i18n/I18nProvider'
import { useSession } from '../modules/identity'
import { queries } from '../queries'
import { recentChats, recentDocs, recentProjects, todayList, toDoList, localDay, type RecentItem } from './homeModel'
import { readRecentProjects } from './projectsModel'

const SHOWN = 6

/**
 * Where a person starts: what needs doing now, today's schedule, and the work touched lately. Everything is read
 * from endpoints the other screens already use; each row opens the screen it came from.
 */
export function HomePage() {
  const { t, locale } = useI18n()
  const { workspaceId = '' } = useParams()
  const session = useSession()
  const workspaceName = useQuery(queries.workspaces()).data?.find((item) => item.id === workspaceId)?.name
  const enabled = workspaceId.length > 0
  const space = useQuery({ ...queries.space(workspaceId), enabled })
  const mine = useQuery({ ...queries.homeWork(workspaceId), enabled })
  const docs = useQuery({ ...queries.docTree(workspaceId), enabled })
  const tickets = mine.data?.tickets ?? []
  const todo = toDoList(tickets)
  const today = todayList(tickets, localDay(new Date()))
  const recent = {
    docs: recentDocs(docs.data ?? [], workspaceId, 5),
    chats: recentChats(space.data?.dms ?? [], space.data?.channels ?? [], workspaceId, 5),
    projects: recentProjects(tickets, space.data?.projects ?? [], workspaceId, 5, session.data ? readRecentProjects(workspaceId, session.data.id) : []),
  }

  return (
    <div className="page-scroll home-page">
      <header className="page-intro">
        <h1>{workspaceName ?? t('nav.home')}</h1>
        <p className="hint">{t('home.hello', { name: session.data?.displayName ?? '' })}</p>
        {/* Saved (Favorites and Later) is also in the side list; here it is one step from the start. */}
        <p>
          <Link className="btn btn-secondary" to={`/w/${workspaceId}/saved`} title={t('saved.homeLead')}>{t('saved.openSaved')}</Link>
          {' '}
          <Link className="btn btn-secondary" to={`/w/${workspaceId}/recent`} title={t('recent.openHint')}>{t('recent.open')}</Link>
        </p>
      </header>
      <div className="home-columns">
        <HomeSection title={t('home.todo')} count={todo.length} more={{ to: `/w/${workspaceId}/my-work`, label: t('home.todoAll') }}>
          <TicketRows workspaceId={workspaceId} today={localDay(new Date())} tickets={todo.slice(0, SHOWN)} pending={mine.isPending} failed={mine.isError} empty={t('home.todoEmpty')} />
        </HomeSection>
        <HomeSection title={t('home.today')} count={today.length}>
          <TicketRows workspaceId={workspaceId} today={localDay(new Date())} tickets={today.slice(0, SHOWN)} pending={mine.isPending} failed={mine.isError} empty={t('home.todayEmpty')} />
        </HomeSection>
        <HomeSection title={t('home.recentDocs')}>
          <RecentColumn items={recent.docs} empty={t('home.recentEmpty')} pending={docs.isPending} failed={docs.isError && !docs.data ? docs : null} locale={locale} fallbackTitle={t('docs.untitled')} />
        </HomeSection>
        <HomeSection title={t('home.recentChats')}>
          <RecentColumn items={recent.chats} empty={t('home.recentEmpty')} pending={space.isPending} failed={space.isError && !space.data ? space : null} locale={locale} fallbackTitle="" />
        </HomeSection>
        <HomeSection title={t('home.recentProjects')}>
          <RecentColumn items={recent.projects} empty={t('home.recentEmpty')} pending={mine.isPending || space.isPending} failed={mine.isError && !mine.data ? mine : space.isError && !space.data ? space : null} locale={locale} fallbackTitle="" />
        </HomeSection>
      </div>
    </div>
  )
}

function HomeSection({ title, count, more, children }: { title: string; count?: number; more?: { to: string; label: string }; children: React.ReactNode }) {
  return (
    <section className="home-section" aria-label={title}>
      <div className="home-section-head">
        <h2>{title}{count ? <span className="home-count">{count}</span> : null}</h2>
        {more ? <Link to={more.to}>{more.label}</Link> : null}
      </div>
      {children}
    </section>
  )
}

function TicketRows({ workspaceId, today, tickets, pending, failed, empty }: { workspaceId: string; today: string; tickets: ScopedTicket[]; pending: boolean; failed: boolean; empty: string }) {
  const { t } = useI18n()
  if (pending) return <p className="hint" role="status">{t('loading')}</p>
  if (failed) return <p className="hint" role="alert">{t('error.generic')}</p>
  if (tickets.length === 0) return <p className="hint">{empty}</p>
  return (
    <ul className="home-list tickets">
      {tickets.map((ticket) => (
        <li key={ticket.id}>
          <Link className={ticket.dueOn !== null && ticket.dueOn <= today ? 'is-due' : undefined} to={`/w/${workspaceId}/projects/${ticket.projectId}/work?panel=ticket:${ticket.id}`}>
            <span className="home-row-title"><b>{ticket.key}</b> {ticket.title}</span>
            <small className="hint">{ticket.projectName} · {ticket.stateName}</small>
            {ticket.dueOn ? <span className="home-due">{ticket.dueOn === today ? t('home.dueToday') : ticket.dueOn}</span> : null}
          </Link>
        </li>
      ))}
    </ul>
  )
}

function RecentColumn({ items, empty, pending, failed, locale, fallbackTitle }: { items: RecentItem[]; empty: string; pending: boolean; failed: { error: unknown; refetch: () => unknown } | null; locale: string; fallbackTitle: string }) {
  if (failed) return <QueryError query={failed} compact />
  return (
    <div className="home-recent">
      {pending ? null : items.length === 0 ? <p className="hint">{empty}</p> : null}
      <ul className="home-list">
        {items.map((item) => (
          <li key={item.id}>
            <Link to={item.to}>
              <span className="home-row-title">{item.title || fallbackTitle}</span>
              <small className="hint">{item.hint ? `${item.hint} · ` : ''}{item.at ? formatMessageTime(item.at, locale) : ''}</small>
            </Link>
          </li>
        ))}
      </ul>
    </div>
  )
}
