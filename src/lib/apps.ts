import type { SwitcherApp } from '@/components/app-switcher'
import { appUrl, REGISTRY } from '@/lib/links'

const liveSwitcherApps: SwitcherApp[] = REGISTRY.entries
  .filter((entry) => entry.switcher && entry.status === 'live')
  .map((entry) => ({
    id: entry.id,
    name: entry.name,
    href: appUrl(entry.id),
    description: entry.description,
  }))

const attoEntry = REGISTRY.entries.find((entry) => entry.id === 'atto1')

// The Argus web apps the app switcher lists, with ATTO1 included so the current app is
// marked in the switcher until atto1 is promoted to switcher: true in the links registry.
export const APPS: SwitcherApp[] = [
  ...liveSwitcherApps,
  ...(attoEntry && !liveSwitcherApps.some((app) => app.id === 'atto1')
    ? [
        {
          id: attoEntry.id,
          name: 'ATTO1',
          href: appUrl('atto1'),
          description: attoEntry.description,
        },
      ]
    : []),
]
