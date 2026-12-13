import { Link, NavLink } from 'react-router'
import { AuthLinks } from '../../auth/routes'

const navigation = [
  { label: 'Головна', href: '/' },
  { label: 'Колекція', href: '/collection' },
  { label: 'Заходи', href: '/events' },
  { label: 'Статті', href: '/articles' },
  { label: 'Відвідування', href: '/visit' },
  { label: 'Контакти', href: '/contacts' },
]

export default function Header() {
  return (
    <header className="border-b border-stone-300">
      <div className="bg-[#fbf5e9] text-stone-900">
        <div className="mx-auto grid max-w-6xl grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-3 px-4 py-5 sm:gap-8 sm:px-8 sm:py-7">
          <img
            src="/arms/pavlograd.png"
            alt="Герб Павлограда"
            className="h-10 w-auto sm:h-16"
          />

          <Link
            to="/"
            className="block text-center font-serif text-base leading-tight font-bold sm:text-2xl lg:text-3xl"
          >
            Історико-краєзнавчий музей міста Павлоград
          </Link>

          <img
            src="/arms/ukraine.png"
            alt="Малий Державний Герб України"
            className="h-10 w-auto sm:h-16"
          />
        </div>
      </div>

      <nav
        aria-label="Основна навігація"
        className="bg-[#f4efe5] text-stone-800"
      >
        <ul className="mx-auto flex max-w-6xl flex-wrap gap-x-6 px-5 sm:gap-x-8 sm:px-8">
          {navigation.map(({ label, href }) => (
            <li key={href}>
              <NavLink
                to={href}
                end={href === '/'}
                className="inline-flex min-h-11 items-center text-sm font-medium underline-offset-4 hover:text-emerald-900 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 aria-[current=page]:text-emerald-900 aria-[current=page]:underline"
              >
                {label}
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>
      <div className="mx-auto max-w-6xl px-5 py-1 text-sm text-stone-900 sm:px-8"><AuthLinks /></div>
    </header>
  )
}
