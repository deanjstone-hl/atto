import { ArrowLeft, Check } from 'lucide-react'

import { PageHeader } from '@/components/page-header'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { cn } from '@/lib/utils'
import { FONTS, type Font } from '@/lib/font-preference'

const FONT_LABELS: Record<Font, { name: string; description: string }> = {
  default: { name: 'IBM Plex Sans', description: 'The default face.' },
  aspekta: { name: 'Aspekta + Azeret Mono', description: 'Aspekta for text, Azeret Mono for code.' },
}

export function SettingsPage({
  font,
  onFontChange,
  onClose,
}: {
  font: Font
  onFontChange: (font: Font) => void
  onClose?: () => void
}) {
  return (
    <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
      <PageHeader
        title="Settings"
        description="Saved on this device and shared by every app on it."
        actions={
          onClose ? (
            <Button variant="outline" onClick={onClose}>
              <ArrowLeft data-icon="inline-start" aria-hidden="true" />
              Back
            </Button>
          ) : undefined
        }
      />

      <Card>
        <CardHeader>
          <CardTitle>Font</CardTitle>
          <CardDescription>Choose the typeface used across the app.</CardDescription>
        </CardHeader>
        <CardContent>
          <div className="flex flex-col gap-2" role="radiogroup" aria-label="Font">
            {FONTS.map((option) => {
              const selected = option === font
              const label = FONT_LABELS[option]
              return (
                <button
                  key={option}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  data-font-option={option}
                  onClick={() => onFontChange(option)}
                  className={cn(
                    'flex min-h-11 w-full items-center gap-3 rounded-lg border px-3 py-2 text-left transition-colors',
                    'hover:bg-muted/60 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 outline-none',
                    selected ? 'border-primary bg-muted/40' : 'border-border bg-background',
                  )}
                >
                  <span className="flex min-w-0 flex-1 flex-col">
                    <span className="text-sm font-medium" {...(option === 'default' ? {} : { 'data-font': option })}>
                      {label.name}
                    </span>
                    <span className="text-xs text-muted-foreground">{label.description}</span>
                  </span>
                  {selected ? <Check aria-hidden="true" className="size-4 shrink-0 text-primary" /> : <span className="size-4 shrink-0" aria-hidden="true" />}
                </button>
              )
            })}
          </div>
        </CardContent>
      </Card>
    </div>
  )
}
