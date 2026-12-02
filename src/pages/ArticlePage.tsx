import { Link, useParams } from 'react-router'
import { article } from '../data/articles'

export default function ArticlePage() {
  const { slug } = useParams()
  const backLink = (
    <Link to="/articles" className="text-[#20352e] underline underline-offset-4">
      ← Усі статті
    </Link>
  )

  return (
    <div className="mx-auto max-w-3xl px-4 py-10 sm:px-8">
      {backLink}

      {slug === article.slug ? (
        <article className="mt-6">
          <h1 className="font-serif text-4xl leading-tight font-bold">
            {article.title}
          </h1>

          <div className="mt-6 space-y-4 text-lg leading-relaxed text-stone-700">
            {article.paragraphs.map((paragraph) => (
              <p key={paragraph}>{paragraph}</p>
            ))}
          </div>
        </article>
      ) : (
        <h1 className="mt-6 font-serif text-4xl font-bold">Статтю не знайдено</h1>
      )}
    </div>
  )
}