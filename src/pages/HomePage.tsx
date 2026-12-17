import { Link } from 'react-router'
import { branches, collections, featuredArticle, highlights, news, rubrics, visitDetails, type EditorialCard } from '../data/home'
import { museumAddress, pages, registryNotice } from '../data/site'

function EditorialCards({ cards, horizontal = false }: { cards: readonly EditorialCard[]; horizontal?: boolean }) {
  return (
    <div className={`grid gap-3 ${horizontal ? 'xl:grid-cols-2' : 'grid-cols-[repeat(auto-fit,minmax(min(100%,15rem),1fr))]'}`}>
      {cards.map(({ title, category, summary, illustration, demo, publicationDate, link }) => (
        <article key={title} className={`museum-card ${horizontal ? 'sm:flex' : ''}`}>
          <svg aria-hidden="true" viewBox="0 0 360 180" preserveAspectRatio="xMidYMid slice"
            className={`museum-media aspect-[12/5] max-h-28 ${horizontal ? 'sm:max-h-none sm:w-40 sm:shrink-0 sm:rounded-t-none sm:rounded-l-museum' : ''}`}>
            <use href={`/museum/illustrations.svg#${illustration}`} />
          </svg>
          <div className="space-y-1 p-3 sm:p-4">
            <div className="flex flex-wrap items-baseline gap-x-3">
              <p className="museum-label">{category}</p>
              {publicationDate && <time dateTime={publicationDate.dateTime} className="text-xs text-museum-muted">{publicationDate.label}</time>}
            </div>
            <h3 className="museum-title text-museum-card">{title}</h3>
            <p className="text-sm leading-relaxed text-museum-muted">{summary}</p>
            {demo && <p className="text-xs font-semibold text-museum-muted">Демонстраційна картка</p>}
            {link && <Link to={link.href} className="museum-link text-sm">{link.label}</Link>}
          </div>
        </article>
      ))}
    </div>
  )
}

export default function HomePage() {
  return (
    <>
      <section className="museum-container py-museum-home-section" aria-labelledby="museum-intro">
        <p className="museum-label flex items-center gap-3">
          <span aria-hidden="true" className="h-1 w-8 bg-museum-aqua" />
          Музейний журнал
        </p>
        <h1 id="museum-intro" className="museum-title mt-2 text-museum-display">Відкривайте історію Павлограда</h1>
        <p className="mt-2 max-w-museum-reading leading-relaxed text-museum-muted">
          Дізнайтеся більше про минуле міста через музейні експонати, архівні світлини та історії павлоградців.
        </p>
        <div className="mt-4 grid gap-3 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <article className="museum-card">
            <figure>
              <img src="/museum/archive-illustration.svg" alt="" width="960" height="500" className="museum-media h-auto max-h-72 object-cover" />
              <figcaption className="px-4 pt-2 text-xs text-museum-muted sm:px-5">
                Ілюстрація-заглушка · не архівне фото
              </figcaption>
            </figure>
            <div className="space-y-2 p-4 pt-3 sm:p-5 sm:pt-3">
              <p className="museum-label">Головна публікація</p>
              <h2 className="museum-title text-museum-heading">{featuredArticle.title}</h2>
              <p className="max-w-prose leading-relaxed text-museum-muted">{featuredArticle.summary}</p>
              <Link to={featuredArticle.href} className="museum-button mt-2">
                Читати статтю <span aria-hidden="true">→</span>
              </Link>
            </div>
          </article>
          <div className="grid content-start gap-3 sm:grid-cols-2 lg:grid-cols-1">
            {highlights.map(({ title, summary, href, link, number, illustration }) => (
              <article key={href} className="museum-card border-t-4 border-t-museum-brand bg-museum-mist">
                <svg aria-hidden="true" viewBox="0 0 360 180"
                  className="museum-media hidden h-28 bg-museum-pale lg:block">
                  <use href={`/museum/illustrations.svg#${illustration}`} />
                </svg>
                <div className="px-4 pt-3 pb-1">
                  <div className="flex items-baseline gap-2">
                    <span aria-hidden="true" className="museum-label rounded-museum bg-museum-pale px-2 py-1">{number}</span>
                    <h2 className="museum-title text-museum-heading">{title}</h2>
                  </div>
                  <p className="mt-1 max-w-prose text-sm leading-relaxed text-museum-muted">{summary}</p>
                  <Link to={href} className="museum-link">{link} <span aria-hidden="true">→</span></Link>
                </div>
              </article>
            ))}
          </div>
        </div>
      </section>
      <section className="border-y border-museum-line bg-museum-mist" aria-labelledby="museum-news">
        <div className="museum-container py-museum-home-section">
          <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-4">
            <h2 id="museum-news" className="museum-title text-museum-heading">Новини та події</h2>
            <Link to={pages.news.href} className="museum-link">Усі новини <span aria-hidden="true">→</span></Link>
          </div>
          <EditorialCards cards={news} />
        </div>
      </section>
      <section className="museum-container py-museum-home-section" aria-labelledby="museum-publications">
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-x-4">
          <h2 id="museum-publications" className="museum-title text-museum-heading">Історії та публікації</h2>
          <Link to="/articles" className="museum-link">Усі статті <span aria-hidden="true">→</span></Link>
        </div>
        <p className="mb-4 text-sm text-museum-muted">Тематичні рубрики. Обкладинки — умовні ілюстрації.</p>
        <EditorialCards cards={rubrics} />
      </section>
      <section className="border-y border-museum-line bg-museum-mist" aria-labelledby="museum-collections">
        <div className="museum-container py-museum-home-section">
          <h2 id="museum-collections" className="museum-title text-museum-heading">Музейна колекція</h2>
          <p className="mt-2 mb-4 text-sm text-museum-muted">Демонстраційні категорії. Ілюстрації не зображують справжні експонати.</p>
          <EditorialCards cards={collections} />
        </div>
      </section>
      <section className="museum-container py-museum-home-section" aria-labelledby="museum-registry">
        <div className="museum-card flex flex-wrap items-center justify-between gap-x-5 gap-y-2 border-l-4 border-l-museum-brand p-4 sm:p-5">
          <div>
            <h2 id="museum-registry" className="museum-title text-museum-heading">Музейний реєстр</h2>
            <p className="mt-2 text-museum-muted">{registryNotice}</p>
          </div>
          <Link to={pages.registry.href} className="museum-link">Про реєстр <span aria-hidden="true">→</span></Link>
        </div>
      </section>
      <section className="museum-container pb-museum-home-section" aria-labelledby="museum-branches">
        <h2 id="museum-branches" className="museum-title mb-3 text-museum-heading">Філії музею</h2>
        <EditorialCards cards={branches} horizontal />
      </section>
      <section className="bg-museum-mist" aria-labelledby="museum-visit">
        <div className="museum-container py-museum-home-section">
          <div className="flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2 id="museum-visit" className="museum-title text-museum-heading">Завітайте до музею</h2>
              <address className="mt-2 font-semibold not-italic">{museumAddress}</address>
            </div>
            <Link to={pages.visit.href} className="museum-button">
              Плануйте візит <span aria-hidden="true">→</span>
            </Link>
          </div>
          <ul className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
            {visitDetails.map(({ title, href, summary }) => (
              <li key={title} className="museum-card px-4 pb-3">
                <Link to={href} className="museum-link">{title}</Link>
                <p className="text-sm text-museum-muted">{summary}</p>
              </li>
            ))}
          </ul>
        </div>
      </section>
    </>
  )
}
