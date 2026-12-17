import { Link } from 'react-router'
import { article } from '../data/articles'

export default function ArticlesPage() {
  return (
    <section className="museum-container py-museum-section">
      <h1 className="museum-title text-museum-display">Статті</h1>

      <article className="mt-8 max-w-museum-reading border-t border-museum-line py-6">
        <h2 className="museum-title text-museum-card">
          <Link
            to={`/articles/${article.slug}`}
            className="museum-link"
          >
            {article.title}
          </Link>
        </h2>
      </article>
    </section>
  )
}
