import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Progress, ProgressLabel, ProgressValue } from '@/components/ui/progress'
import type { ChargingNow } from '@/lib/dashboard/shape'
import { formatDateTime, formatDuration, formatKwh } from './format'

type ChargingNowCardProps = {
  charge: ChargingNow | null
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col gap-1">
      <dt className="text-2xs text-muted-foreground">{label}</dt>
      <dd className="text-base font-medium tabular-nums">{value}</dd>
    </div>
  )
}

// Renders nothing when no charge is going, so the dashboard shows the row only while it is true.
export function ChargingNowCard({ charge }: ChargingNowCardProps) {
  if (charge === null) return null

  return (
    <Card>
      <CardHeader>
        <CardTitle>Charging now</CardTitle>
        <CardDescription>As of {formatDateTime(charge.observedAt)}</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-5">
        <Progress value={charge.socPct}>
          <ProgressLabel>State of charge</ProgressLabel>
          <ProgressValue />
        </Progress>
        <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
          <Stat label="Started" value={formatDateTime(charge.startedAt)} />
          <Stat label="Charge at start" value={`${charge.startSocPct}%`} />
          <Stat label="Elapsed" value={formatDuration(charge.elapsedMinutes)} />
          <Stat label="Energy so far" value={charge.energyKwh === null ? '—' : formatKwh(charge.energyKwh)} />
        </dl>
      </CardContent>
    </Card>
  )
}
