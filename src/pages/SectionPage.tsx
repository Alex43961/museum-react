type SectionPageProps = {
  label: string
  summary?: string
  address?: string
  links?: readonly { label: string; href: string }[]
}

export default function SectionPage({ label, summary, address, links }: SectionPageProps) {
  return (
    <section className="museum-container space-y-4 py-museum-section">
      <h1 className="museum-title text-museum-display">{label}</h1>
      {address && <address className="font-semibold not-italic">{address}</address>}
      {summary && <p className="max-w-prose leading-relaxed text-museum-muted">{summary}</p>}
      {links && (
        <ul className="flex flex-wrap gap-x-5">
          {links.map(({ label, href }) => <li key={href}><a href={href} className="museum-link">{label}</a></li>)}
        </ul>
      )}
    </section>
  )
}
