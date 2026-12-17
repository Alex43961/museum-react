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
    <main className="museum-container max-w-4xl py-8">
      <Link to="/articles" className="museum-link">
        ← До статей
      </Link>

      <div className="mt-5 flex flex-wrap items-center justify-between gap-4">
        <h1 className="museum-title text-museum-heading">Редактор статті</h1>
        <button
          type="button"
          onClick={() => setShowPreview((current) => !current)}
          className="museum-button"
        >
          {showPreview ? 'До редагування' : 'Попередній перегляд'}
        </button>
      </div>

      {showPreview ? (
        <article className="museum-card mt-6 bg-museum-mist p-4 sm:p-10">
          <h2 className="museum-title mb-6 text-museum-heading">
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
              className="museum-field mt-1 block"
            />
            <p className="mt-2 text-sm text-stone-600">
              Символів: {Array.from(titleSegments.segment(title)).length}
            </p>
          </div>

          <ArticleEditor key={revision} content={body} onChange={setBody} />

          <button
            type="button"
            onClick={resetDraft}
            className="museum-button"
          >
            Скинути зміни
          </button>
        </div>
      )}
    </main>
  )
}
