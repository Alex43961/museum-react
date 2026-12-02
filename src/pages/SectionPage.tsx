export default function SectionPage({ title }: { title: string }) {
  return (
    <div className="mx-auto max-w-6xl px-4 py-10 sm:px-8">
      <h1 className="font-serif text-4xl font-bold">{title}</h1>
    </div>
  )
}