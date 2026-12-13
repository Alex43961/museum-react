import { useState } from 'react'
import type { ChangeEvent } from 'react'
import { EditorContent, useEditor, useEditorState } from '@tiptap/react'
import type { JSONContent } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import Image from '@tiptap/extension-image'
import { TextStyleKit } from '@tiptap/extension-text-style'

type ArticleEditorProps = {
  content: JSONContent
  readOnly?: boolean
  onChange?: (content: JSONContent) => void
}

const extensions = [
  StarterKit.configure({ heading: { levels: [2, 3] } }),
  TextStyleKit,
  Image.configure({ allowBase64: true }),
]

const controlClass =
  'rounded border border-stone-300 bg-white px-3 py-2 text-sm ' +
  'hover:bg-stone-100 disabled:opacity-40 aria-pressed:bg-stone-200'

const imageTypes = ['image/jpeg', 'image/png', 'image/webp']
const maxImageSize = 3 * 1024 * 1024

export default function ArticleEditor({
  content,
  readOnly = false,
  onChange,
}: ArticleEditorProps) {
  const [imageError, setImageError] = useState('')
  const [imageAlt, setImageAlt] = useState('')

  const editor = useEditor({
    // Create the editor after the lazy route commits, not while Suspense is rendering it.
    immediatelyRender: false,
    extensions,
    content,
    editable: !readOnly,
    editorProps: {
      attributes: {
        'aria-label': 'Текст статті',
        class:
          'break-words leading-relaxed outline-none ' +
          '[&_p]:my-3 [&_h2]:mt-6 [&_h2]:text-2xl [&_h2]:font-bold ' +
          '[&_h3]:mt-4 [&_h3]:text-xl [&_h3]:font-bold ' +
          '[&_ul]:my-3 [&_ul]:list-disc [&_ul]:pl-6 ' +
          '[&_ol]:my-3 [&_ol]:list-decimal [&_ol]:pl-6 ' +
          '[&_img]:my-4 [&_img]:h-auto [&_img]:max-w-full',
      },
    },
    onUpdate: ({ editor }) => onChange?.(editor.getJSON()),
  })

  const state = useEditorState({
    editor,
    selector: ({ editor }) => ({
      bold: editor?.isActive('bold') ?? false,
      italic: editor?.isActive('italic') ?? false,
      bulletList: editor?.isActive('bulletList') ?? false,
      orderedList: editor?.isActive('orderedList') ?? false,
      canUndo: editor?.can().undo() ?? false,
      canRedo: editor?.can().redo() ?? false,
      block: editor?.isActive('heading', { level: 2 })
        ? 'h2'
        : editor?.isActive('heading', { level: 3 })
          ? 'h3'
          : 'paragraph',
      fontFamily: editor?.getAttributes('textStyle').fontFamily ?? '',
      fontSize: editor?.getAttributes('textStyle').fontSize ?? '',
      length: editor?.getText({ blockSeparator: '\n' }).length ?? 0,
    }),
  })

  if (!editor || !state) return null

  if (readOnly) {
    return <EditorContent editor={editor} />
  }

  function insertImage(event: ChangeEvent<HTMLInputElement>) {
    const file = event.currentTarget.files?.[0]
    event.currentTarget.value = ''
    if (!file || !editor) return

    if (!imageTypes.includes(file.type) || file.size > maxImageSize) {
      setImageError('Виберіть зображення JPG, PNG або WebP розміром до 3 МБ.')
      return
    }

    setImageError('')
    const alt = imageAlt.trim()
    const reader = new FileReader()

    reader.onload = () => {
      if (editor.isDestroyed || typeof reader.result !== 'string') return

      const inserted = editor.chain().focus().setImage({
        src: reader.result,
        alt,
      }).run()

      if (inserted) {
        setImageAlt('')
      } else {
        setImageError('Не вдалося вставити зображення в цьому місці.')
      }
    }

    reader.onerror = () => setImageError('Не вдалося прочитати зображення.')
    reader.readAsDataURL(file)
  }

  return (
    <section aria-labelledby="article-body-label">
      <h2 id="article-body-label" className="mb-2 font-medium">
        Текст статті
      </h2>

      <div className="rounded-lg border border-stone-300 bg-white focus-within:border-emerald-800">
        <div
          role="group"
          aria-label="Форматування тексту"
          className="flex flex-wrap gap-2 border-b border-stone-200 bg-stone-50 p-3"
        >
          <select
            aria-label="Тип абзацу"
            className={controlClass}
            value={state.block}
            onChange={(event) => {
              const value = event.target.value
              const chain = editor.chain().focus()

              if (value === 'paragraph') {
                chain.setParagraph().run()
              } else {
                chain.setHeading({ level: value === 'h2' ? 2 : 3 }).run()
              }
            }}
          >
            <option value="paragraph">Абзац</option>
            <option value="h2">Заголовок</option>
            <option value="h3">Підзаголовок</option>
          </select>

          <select
            aria-label="Шрифт"
            className={controlClass}
            value={state.fontFamily}
            onChange={(event) => {
              const value = event.target.value
              const chain = editor.chain().focus()
              if (value) chain.setFontFamily(value).run()
              else chain.unsetFontFamily().run()
            }}
          >
            <option value="">Основний шрифт</option>
            <option value="Georgia">Georgia</option>
            <option value="Arial">Arial</option>
          </select>

          <select
            aria-label="Розмір шрифту"
            className={controlClass}
            value={state.fontSize}
            onChange={(event) => {
              const value = event.target.value
              const chain = editor.chain().focus()
              if (value) chain.setFontSize(value).run()
              else chain.unsetFontSize().run()
            }}
          >
            <option value="">Стандартний розмір</option>
            <option value="16px">16 px</option>
            <option value="20px">20 px</option>
            <option value="24px">24 px</option>
          </select>

          <button type="button" className={controlClass} aria-pressed={state.bold}
            onClick={() => editor.chain().focus().toggleBold().run()}>
            Жирний
          </button>
          <button type="button" className={controlClass} aria-pressed={state.italic}
            onClick={() => editor.chain().focus().toggleItalic().run()}>
            Курсив
          </button>
          <button type="button" className={controlClass} aria-pressed={state.bulletList}
            onClick={() => editor.chain().focus().toggleBulletList().run()}>
            Маркери
          </button>
          <button type="button" className={controlClass} aria-pressed={state.orderedList}
            onClick={() => editor.chain().focus().toggleOrderedList().run()}>
            Нумерація
          </button>
          <button type="button" className={controlClass} disabled={!state.canUndo}
            onClick={() => editor.chain().focus().undo().run()}>
            Скасувати
          </button>
          <button type="button" className={controlClass} disabled={!state.canRedo}
            onClick={() => editor.chain().focus().redo().run()}>
            Повторити
          </button>
        </div>

        <EditorContent
          editor={editor}
          className="[&_.tiptap]:min-h-56 [&_.tiptap]:px-4 [&_.tiptap]:py-3"
        />

        <div className="space-y-2 border-t border-stone-200 p-3 text-sm">
          <label className="block">
            Опис фото
            <input
              value={imageAlt}
              onChange={(event) => setImageAlt(event.target.value)}
              className="ml-2 rounded border border-stone-300 px-2 py-1"
            />
          </label>
          <label className="block">
            Вставити фото
            <input
              type="file"
              accept="image/jpeg,image/png,image/webp"
              onChange={insertImage}
              className="ml-2 max-w-full"
            />
          </label>
          {imageError && <p role="alert" className="text-red-700">{imageError}</p>}
        </div>
      </div>

      <p className="mt-2 text-sm text-stone-600">Символів: {state.length}</p>
    </section>
  )
}
