import { Gauge, Settings } from 'lucide-react'
import { useCallback, useState } from 'react'

import { AppShell, type ShellSection } from '@/components/app-shell'
import { SessionEnded } from '@/components/auth/session-ended'
import { SignOutLink } from '@/components/auth/sign-out-link'
import { Dashboard } from '@/components/dashboard/dashboard'
import { EntryPage } from '@/components/entry/entry-page'
import type { Entry } from '@/components/entry/entry'
import { SettingsPage } from '@/components/settings/settings-page'
import { StatusStrip } from '@/components/status-strip'
import { Button } from '@/components/ui/button'
import { useFontPreference } from '@/hooks/use-font-preference'
import { useSession } from '@/hooks/use-session'
import { useThemePreference } from '@/hooks/use-theme-preference'
import type { ApiClient } from '@/lib/api'
import { APPS } from '@/lib/apps'
import { COOKIE_DOMAIN } from '@/lib/links'
import type { NavLinkProps } from '@/lib/nav-link'

const DASHBOARD_HREF = '#dashboard'
const SECTIONS: ShellSection[] = [
  { id: 'dashboard', label: 'Dashboard', href: DASHBOARD_HREF, icon: <Gauge /> },
]

// Cloudflare Access signs the user in before this page is served, and the Worker
// refuses any API call without its token. This gate only asks the Worker who is
// signed in, so the dashboard is not mounted (and loads nothing) until that is known,
// and it replaces the dashboard with a prompt if the Access session ends.
function App({ api }: { api: ApiClient }) {
  const session = useSession(api)
  const [entry, setEntry] = useState<Entry | null>(null)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const { preference, setMode } = useThemePreference({ cookieDomain: COOKIE_DOMAIN })
  const { font, setFont } = useFontPreference({ cookieDomain: COOKIE_DOMAIN })

  const returnToDashboard = useCallback(() => {
    setSettingsOpen(false)
    setEntry(null)
  }, [])

  const renderLink = useCallback(
    ({ href, children, onClick, ...props }: NavLinkProps) => {
      if (href === DASHBOARD_HREF) {
        return (
          <a
            href={href}
            {...props}
            onClick={(event) => {
              event.preventDefault()
              returnToDashboard()
              onClick?.(event)
            }}
          >
            {children}
          </a>
        )
      }
      return (
        <a href={href} onClick={onClick} {...props}>
          {children}
        </a>
      )
    },
    [returnToDashboard],
  )

  if (session.status === 'loading') {
    return (
      <>
        <StatusStrip />
        <main className="min-h-app" aria-busy="true" aria-label="Checking sign-in" />
      </>
    )
  }

  if (session.status === 'ended') return <SessionEnded />

  if (session.status === 'error') {
    return (
      <>
        <StatusStrip />
        <main className="mx-auto flex min-h-app max-w-sm flex-col justify-center px-edge pt-[calc(env(safe-area-inset-top)+max(0.75rem,12px)+1rem)] pb-edge sm:p-6">
          <p role="alert" className="text-sm text-destructive">
            Couldn't check your sign-in: {session.message}
          </p>
        </main>
      </>
    )
  }

  const isSubpage = settingsOpen || entry !== null

  return (
    <AppShell
      appName="ATTO1"
      sections={SECTIONS}
      activeSectionId={settingsOpen ? undefined : 'dashboard'}
      apps={APPS}
      currentAppId="atto1"
      mode={preference.mode}
      onModeChange={setMode}
      back={isSubpage ? { href: DASHBOARD_HREF, label: 'Back to dashboard' } : undefined}
      renderLink={renderLink}
      headerActions={
        <>
          {!settingsOpen && (
            <Button
              variant="ghost"
              size="icon"
              aria-label="Settings"
              className="min-h-11 min-w-11 sm:w-auto sm:gap-1.5 sm:px-3"
              onClick={() => {
                setEntry(null)
                setSettingsOpen(true)
              }}
            >
              <Settings aria-hidden="true" />
              <span className="max-sm:sr-only">Settings</span>
            </Button>
          )}
          <SignOutLink />
        </>
      }
    >
      {settingsOpen ? (
        <SettingsPage font={font} onFontChange={setFont} />
      ) : entry !== null ? (
        // Leaving an entry page unmounts it and remounts the dashboard, which reloads, so a
        // saved row shows up without any cache to invalidate.
        <EntryPage api={api} entry={entry} onSaved={() => setEntry(null)} onCancel={() => setEntry(null)} />
      ) : (
        <Dashboard api={api} onAdd={setEntry} />
      )}
    </AppShell>
  )
}

export default App
