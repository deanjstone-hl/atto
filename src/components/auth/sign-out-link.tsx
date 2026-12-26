import { LogOut } from 'lucide-react'
import { buttonVariants } from '@/components/ui/button'
import { cn } from '@/lib/utils'

// Cloudflare Access serves this path itself, at the edge: it clears the Access
// session cookie and returns to the login page. The Worker never sees the request.
export const ACCESS_LOGOUT_PATH = '/cdn-cgi/access/logout'

export function SignOutLink() {
  return (
    <a
      href={ACCESS_LOGOUT_PATH}
      data-slot="button"
      className={cn(buttonVariants({ variant: 'ghost', size: 'icon' }), 'min-h-11 min-w-11 sm:w-auto sm:gap-1.5 sm:px-3')}
    >
      <LogOut aria-hidden="true" />
      <span className="max-sm:sr-only">Sign out</span>
    </a>
  )
}
