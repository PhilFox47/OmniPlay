import DocsLink from '../../components/DocsLink'
import { useSystem } from '../../lib/queries'

/** The version, the license and links, and the switch for the usage report. */
export function AboutPanel() {
  const { data: sys } = useSystem()
  if (!sys) return null
  return (
      <section className="panel stack" style={{ gap: 10 }}>
        <h2 className="h3">About OmniPlay</h2>
        <p className="small muted">OmniPlay {sys.omniplayVersion ?? 'version unavailable'} · Renplay base {sys.version}</p>
        {sys.revision && <p className="small muted" style={{ overflowWrap: 'anywhere' }}>Commit <a className="link" href={`https://github.com/PhilFox47/OmniPlay/commit/${sys.revision}`} target="_blank" rel="noreferrer">{sys.revision}</a></p>}
        <p className="small muted">OmniPlay is an independent fork of Renplay under the MIT license. Game art belongs to its developers.</p>
        <p className="small muted">Usage reporting is disabled in OmniPlay. The upstream catalog and engine downloads remain available.</p>
        <div className="actions" style={{ gap: 16 }}>
          <DocsLink>Upstream docs</DocsLink>
          <DocsLink path="troubleshooting/">Troubleshooting</DocsLink>
          <a className="link small" style={{ minHeight: 44, display: 'inline-flex', alignItems: 'center' }} href="https://github.com/PhilFox47/OmniPlay/releases" target="_blank" rel="noreferrer">Release notes ↗</a>
          <a className="link small" style={{ minHeight: 44, display: 'inline-flex', alignItems: 'center' }} href="https://github.com/PhilFox47/OmniPlay" target="_blank" rel="noreferrer">GitHub ↗</a>
          <a className="link small" style={{ minHeight: 44, display: 'inline-flex', alignItems: 'center' }} href="https://github.com/PhilFox47/OmniPlay/issues" target="_blank" rel="noreferrer">Issues ↗</a>
          <a className="link small" style={{ minHeight: 44, display: 'inline-flex', alignItems: 'center' }} href="https://github.com/PhilFox47/OmniPlay/blob/dev/LICENSE" target="_blank" rel="noreferrer">License ↗</a>
        </div>
      </section>
  )
}
