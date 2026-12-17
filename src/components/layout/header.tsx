import { useEffect, useRef, useState, type MouseEvent } from 'react'
import { Link, NavLink, useLocation } from 'react-router'
import { AuthLinks } from '../../auth/routes'
import { museumName, museumTagline, navigation } from '../../data/site'
import UkraineFlag from './UkraineFlag'

export default function Header() {
  const { key, pathname } = useLocation()
  return (
    <header>
      <a href="#museum-content" className="sr-only focus:not-sr-only focus:absolute focus:z-30 focus:m-2 focus:rounded-museum focus:bg-museum-paper focus:p-3 focus:text-museum-deep">
        Перейти до вмісту
      </a>
      <div className="bg-museum-paper text-museum-deep">
        <div className="museum-container museum-masthead grid items-center justify-items-center gap-2 py-3 sm:gap-5 sm:py-4">
          <img src="/arms/pavlograd.png" alt="Герб Павлограда" width="108" height="122"
            className="h-auto w-[clamp(31px,5vw,60px)]" />
          <div className="text-center">
            <UkraineFlag className="mx-auto h-auto w-[30px] sm:w-[42px]" />
            <Link to="/" className="inline-grid min-h-11 max-w-full items-center py-1 font-sans text-[clamp(1.0625rem,0.8rem+1.55vw,2.125rem)] leading-tight font-bold hover:underline">
              {museumName}
            </Link>
            <p className="text-sm text-museum-muted">{museumTagline}</p>
          </div>
          <div className="museum-logo">
            <img src="/logo/museum-logo.jpg" alt="Логотип Павлоградського музею" width="1280" height="1163" />
          </div>
        </div>
      </div>
      <div className="museum-inverse bg-museum-deep text-museum-paper">
        <div className="museum-container md:flex md:flex-wrap md:items-start md:justify-between md:gap-x-4">
          <SiteNavigation key={`site-${key}`} pathname={pathname} />
          <AuthLinks key={`account-${key}`} onNavigate={focusContent} />
        </div>
      </div>
    </header>
  )
}

function focusContent(event: MouseEvent<HTMLAnchorElement>) {
  if (!event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
    document.getElementById('museum-content')?.focus({ preventScroll: true })
  }
}

function SiteNavigation({ pathname }: { pathname: string }) {
  const [open, setOpen] = useState(false)
  const [expanded, setExpanded] = useState<string>()
  const nav = useRef<HTMLElement>(null)
  const toggle = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!open && !expanded) return
    const closeOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !nav.current?.contains(event.target)) {
        setOpen(false)
        setExpanded(undefined)
      }
    }
    document.addEventListener('pointerdown', closeOutside)
    return () => document.removeEventListener('pointerdown', closeOutside)
  }, [open, expanded])

  return (
    <nav ref={nav} aria-label="Основна навігація" className="py-1"
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setExpanded(undefined)
      }}
      onKeyDown={(event) => {
        if (event.key !== 'Escape') return
        if (expanded) {
          event.preventDefault()
          document.getElementById(`museum-toggle-${expanded}`)?.focus()
          setExpanded(undefined)
        } else if (open) {
          event.preventDefault()
          toggle.current?.focus()
          setOpen(false)
        }
      }}>
      <button ref={toggle} type="button" aria-expanded={open} aria-controls="museum-navigation"
        className="museum-nav-link gap-2 md:hidden" onClick={() => {
          setOpen(!open)
          setExpanded(undefined)
        }}>
        <svg aria-hidden="true" viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="2">
          <path d={open ? 'm6 6 12 12M18 6 6 18' : 'M3 6h18M3 12h18M3 18h18'} />
        </svg>
        Меню
      </button>
      <ul id="museum-navigation" className={`${open ? 'grid' : 'hidden'} gap-1 md:flex md:flex-wrap`}>
        {navigation.map((item) => {
          if ('href' in item) {
            return <li key={item.href}>
              <NavLink to={item.href} end={item.href === '/'} className="museum-nav-link" onClick={focusContent}>
                {item.label}
              </NavLink>
            </li>
          }
          const isOpen = item.id === expanded
          const isCurrent = item.paths.some((path) => pathname === path || pathname.startsWith(`${path}/`))
          return <li key={item.id} className="museum-nav-group relative">
            <button type="button" id={`museum-toggle-${item.id}`} className="museum-nav-link w-full justify-between gap-2"
              aria-expanded={isOpen} aria-controls={`museum-group-${item.id}`} data-current={isCurrent || undefined}
              onClick={() => setExpanded(isOpen ? undefined : item.id)}>
              {item.label}
              <svg aria-hidden="true" className={`size-4 shrink-0 ${isOpen ? 'rotate-180' : ''}`} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5">
                <path d="m3 6 5 5 5-5" />
              </svg>
            </button>
            <ul id={`museum-group-${item.id}`} className="museum-dropdown" hidden={!isOpen}>
              {item.items.map(({ label, href }) => (
                <li key={href}><NavLink to={href} end className="museum-nav-link" onClick={focusContent}>{label}</NavLink></li>
              ))}
            </ul>
          </li>
        })}
      </ul>
    </nav>
  )
}
