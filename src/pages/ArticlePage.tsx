import { Link, useParams } from 'react-router'
import { article } from '../data/articles'

export default function ArticlePage() {
  const { slug } = useParams()
  const backLink = (
    <Link to="/articles" className="museum-link">
      ← Усі статті
    </Link>
  )

  return (
    <div className="museum-container max-w-museum-reading py-museum-section">
      {backLink}

      {slug === article.slug ? (
        <article className="mt-6">
          <h1 className="museum-title text-museum-display">
            {article.title}
          </h1>

          <div className="mt-6 space-y-4 leading-relaxed text-museum-ink sm:text-[1.0625rem]">
            {article.paragraphs.map((paragraph) => (
              <p key={paragraph}>{paragraph}</p>
            ))}
          </div>
        </article>
      ) : (
        <h1 className="museum-title mt-6 text-museum-display">Статтю не знайдено</h1>
      )}
    </div>
  )
}
