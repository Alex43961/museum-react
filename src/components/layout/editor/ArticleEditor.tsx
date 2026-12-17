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
  'min-h-11 max-w-full rounded-museum border border-museum-field bg-museum-paper px-3 py-2 text-sm ' +
  'hover:bg-museum-mist disabled:opacity-60 aria-pressed:bg-museum-pale'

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
          'wrap-anywhere leading-relaxed focus-visible:outline-offset-[-3px] ' +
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

      <div className="museum-card focus-within:border-museum-action">
        <div
          role="group"
          aria-label="Форматування тексту"
          className="flex flex-wrap gap-2 rounded-t-museum border-b border-museum-line bg-museum-mist p-3"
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

        <div className="space-y-2 border-t border-museum-line p-3 text-sm">
          <label className="block">
            Опис фото
            <input
              value={imageAlt}
              onChange={(event) => setImageAlt(event.target.value)}
              className="museum-field mt-1 block"
            />
          </label>
          <label className="block">
            Вставити фото
            <input
              type="file"
              accept="image/jpeg,image/png,image/webp"
              onChange={insertImage}
              className="mt-1 block min-h-11 w-full"
            />
          </label>
          {imageError && <p role="alert" className="text-museum-error">{imageError}</p>}
        </div>
      </div>

      <p className="mt-2 text-sm text-stone-600">Символів: {state.length}</p>
    </section>
  )
}
