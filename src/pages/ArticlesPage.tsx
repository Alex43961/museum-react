import { Link } from 'react-router'
import { article } from '../data/articles'

export default function ArticlesPage() {
  return (
    <section className="mx-auto max-w-6xl px-4 py-10 sm:px-8">
      <h1 className="font-serif text-4xl font-bold">Статті</h1>

      <article className="mt-8 max-w-2xl border-t border-stone-300 py-6">
        <h2 className="font-serif text-2xl font-bold">
          <Link
            to={`/articles/${article.slug}`}
            className="text-[#20352e] underline-offset-4 hover:underline"
          >
            {article.title}
          </Link>
        </h2>
      </article>
    </section>
  )
}