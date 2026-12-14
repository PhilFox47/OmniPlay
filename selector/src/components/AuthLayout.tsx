import { useQuery } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { api } from '../lib/api'
import { RoomProvider, useRoom } from '../lantern/Room'
import type { Health } from '@shared/api'

function BrandRoom() {
  useRoom({ game: null, brand: true })
  return null
}

/** Sign-in and setup: the logo on the brand room, one narrow column. */
export default function AuthLayout({ children, wide = false }: { children: ReactNode; wide?: boolean }) {
  const { data } = useQuery({ queryKey: ['health'], queryFn: () => api<Health>('/api/health', { cache: 'no-store' }), refetchOnMount: 'always', refetchInterval: 30000 })
  return (
    <RoomProvider>
      <BrandRoom />
      <div className="auth" role="main">
        <div className="box" style={wide ? { maxWidth: 448 } : undefined}>
          {children}
          <p className="center xs muted" style={{ marginTop: 28 }}>
            OmniPlay{data?.omniplayVersion ? ` ${data.omniplayVersion}` : data?.version ? ` (Renplay base ${data.version})` : ''}{data?.revision ? ` · ${data.revision.slice(0, 7)}` : ''}
          </p>
        </div>
      </div>
    </RoomProvider>
  )
}
