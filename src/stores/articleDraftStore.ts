import type { JSONContent } from '@tiptap/react'
import { create } from 'zustand'
import { article } from '../data/articles'

function createInitialBody(): JSONContent {
  return {
    type: 'doc',
    content: article.paragraphs.map((text) => ({
      type: 'paragraph',
      content: [{ type: 'text', text }],
    })),
  }
}

type ArticleDraftStore = {
  title: string
  body: JSONContent
  revision: number
  setTitle: (title: string) => void
  setBody: (body: JSONContent) => void
  resetDraft: () => void
}

export const useArticleDraftStore = create<ArticleDraftStore>((set) => ({
  title: article.title,
  body: createInitialBody(),
  revision: 0,
  setTitle: (title) => set({ title }),
  setBody: (body) => set({ body }),
  resetDraft: () =>
    set((state) => ({
      title: article.title,
      body: createInitialBody(),
      revision: state.revision + 1,
    })),
}))