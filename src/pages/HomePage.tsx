import Sidebar from '../components/layout/sidebar'

export default function HomePage() {
  return (
    <div className="mx-auto grid max-w-6xl gap-8 px-4 py-10 sm:px-8 lg:grid-cols-[minmax(0,1fr)_17rem]">
      <section>
        <h1 className="font-serif text-4xl leading-tight font-bold sm:text-5xl">
          Історія Павлограда
        </h1>

        <p className="mt-5 max-w-xl text-lg leading-relaxed text-stone-700">
          Дізнайтеся більше про минуле міста через музейні експонати,
          архівні світлини та історії павлоградців.
        </p>
      </section>

      <Sidebar />
    </div>
  )
}