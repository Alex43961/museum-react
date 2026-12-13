import { useState } from 'react'
import { Link } from 'react-router'
import ArticleEditor from '../components/layout/editor/ArticleEditor'
import { useArticleDraftStore } from '../stores/articleDraftStore'

const titleSegments = new Intl.Segmenter('uk', { granularity: 'grapheme' })

export default function AdminArticlesPage() {
  const [showPreview, setShowPreview] = useState(false)
  const { title, body, revision, setTitle, setBody, resetDraft } =
    useArticleDraftStore()

  return (
    <main className="mx-auto max-w-4xl px-4 py-8 text-stone-900 sm:px-8">
      <Link to="/articles" className="underline underline-offset-4">
        ← До статей
      </Link>

      <div className="mt-5 flex flex-wrap items-center justify-between gap-4">
        <h1 className="font-serif text-3xl font-bold">Редактор статті</h1>
        <button
          type="button"
          onClick={() => setShowPreview((current) => !current)}
          className="rounded bg-[#20352e] px-4 py-2 text-white"
        >
          {showPreview ? 'До редагування' : 'Попередній перегляд'}
        </button>
      </div>

      {showPreview ? (
        <article className="mt-6 rounded-lg bg-[#fbf5e9] p-6 sm:p-10">
          <h2 className="mb-6 break-words font-serif text-4xl font-bold">
            {title.trim() || 'Без заголовка'}
          </h2>
          <ArticleEditor key="preview" content={body} readOnly />
        </article>
      ) : (
        <div className="mt-6 space-y-6">
          <div>
            <label className="block font-medium" htmlFor="article-title">
              Заголовок
            </label>
            <input
              id="article-title"
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              className="mt-1 block w-full rounded border border-stone-400 p-2"
            />
            <p className="mt-2 text-sm text-stone-600">
              Символів: {Array.from(titleSegments.segment(title)).length}
            </p>
          </div>

          <ArticleEditor key={revision} content={body} onChange={setBody} />

          <button
            type="button"
            onClick={resetDraft}
            className="rounded border border-stone-400 px-4 py-2"
          >
            Скинути зміни
          </button>
        </div>
      )}
    </main>
  )
}
