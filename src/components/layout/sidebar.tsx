import { Link } from 'react-router'

export default function Sidebar() {
  return (
    <aside className="self-start border-t-2 border-[#20352e] bg-[#f4efe5] p-6">
      <h2 className="font-serif text-xl font-bold">Для відвідувачів</h2>

      <ul className="mt-4 divide-y divide-stone-300">
        <li>
          <Link to="/visit" className="block py-3 hover:underline">
            Години роботи та відвідування
          </Link>
        </li>
        <li>
          <Link to="/events" className="block py-3 hover:underline">
            Виставки та заходи
          </Link>
        </li>
      </ul>
    </aside>
  )
}