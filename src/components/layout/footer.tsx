import { Link } from 'react-router'

export default function Footer() {
  return (
    <footer className="bg-[#20352e] text-[#fbf5e9]">
      <div className="mx-auto flex max-w-6xl flex-col gap-6 px-4 py-8 sm:flex-row sm:items-center sm:justify-between sm:px-8">
        <div>
          <p className="max-w-sm font-serif text-xl leading-snug font-bold">
            Історико-краєзнавчий музей міста Павлоград
          </p>
          <p className="mt-2 text-sm text-stone-300">Портфоліо-проєкт</p>
        </div>

        <nav aria-label="Посилання в підвалі">
          <ul className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
            <li>
              <Link to="/visit" className="underline underline-offset-4">
                Відвідування
              </Link>
            </li>
            <li>
              <Link to="/contacts" className="underline underline-offset-4">
                Контакти
              </Link>
            </li>
          </ul>
        </nav>
      </div>
    </footer>
  )
}