import { LockKeyhole } from 'lucide-react'
import { StatusStrip } from '@/components/status-strip'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'

// Shown when Cloudflare Access ends the session under an open page. Reloading sends
// the browser back through Access's login.
export function SessionEnded() {
  return (
    <>
      <StatusStrip />
      <main className="mx-auto flex min-h-app max-w-sm flex-col justify-center gap-4 px-edge pt-[calc(env(safe-area-inset-top)+max(0.75rem,12px)+1rem)] pb-edge sm:p-6">
        <Card role="alert">
          <CardHeader>
            <CardTitle>
              <h1 className="flex items-center gap-2 font-heading text-xl font-semibold tracking-tight">
                <LockKeyhole className="size-5" aria-hidden="true" />
                Your sign-in has ended
              </h1>
            </CardTitle>
            <CardDescription>Reload the page to sign in again.</CardDescription>
          </CardHeader>
          <CardContent>
            <Button onClick={() => window.location.reload()}>Reload</Button>
          </CardContent>
        </Card>
      </main>
    </>
  )
}
