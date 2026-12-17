import { Link } from 'react-router'
import {
  footerNavigation, museumAddress, museumEmail, museumName, museumPhone, museumTagline,
  preliminaryContactsNotice, socialLinks,
} from '../../data/site'
import UkraineFlag from './UkraineFlag'

const iconPaths = {
  pin: 'M20 10c0 5-8 11-8 11S4 15 4 10a8 8 0 1 1 16 0Z M15 10a3 3 0 1 0-6 0 3 3 0 0 0 6 0Z',
  phone: 'M6 3h4l2 5-3 2a13 13 0 0 0 5 5l2-3 5 2v4c0 2-2 3-4 3A16 16 0 0 1 3 7c0-2 1-4 3-4Z',
  mail: 'M3 5h18v14H3z M3 6l9 7 9-7',
  telegram: 'M21 3 3 10l6 3 3 7 9-17Z M9 13l7-6',
  facebook: 'M14 21v-8h3l1-4h-4V7c0-1 .5-2 2-2h2V2h-3c-3 0-5 2-5 5v2H7v4h3v8z',
}

function FooterIcon({ name }: { name: keyof typeof iconPaths }) {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="size-5 shrink-0" fill="none"
      stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
      <path d={iconPaths[name]} />
    </svg>
  )
}

export default function Footer() {
  return (
    <footer className="museum-inverse bg-museum-deep text-museum-paper">
      <div className="museum-container grid gap-6 py-7 md:grid-cols-[minmax(0,1.4fr)_minmax(0,1fr)_minmax(0,1fr)]">
        <div>
          <p className="max-w-md text-museum-card leading-snug font-bold">
            {museumName}
          </p>
          <p className="mt-1 text-sm text-museum-pale">{museumTagline}</p>
          <address className="mt-3 text-sm not-italic">
            <p className="flex items-start gap-2 py-2"><FooterIcon name="pin" />{museumAddress}</p>
            <ul>
              <li><a href={museumPhone.href} className="museum-footer-link gap-2"><FooterIcon name="phone" />{museumPhone.label}</a></li>
              <li><a href={museumEmail.href} className="museum-footer-link gap-2"><FooterIcon name="mail" />{museumEmail.label}</a></li>
            </ul>
            <p className="text-sm text-museum-pale">{preliminaryContactsNotice}</p>
          </address>
          <ul aria-label="Соціальні мережі" className="mt-3 flex flex-wrap gap-2">
            {socialLinks.map(({ label, href, icon }) => (
              <li key={href}>
                <a href={href} aria-label={label} className="museum-footer-link size-11 justify-center border border-museum-mint">
                  <FooterIcon name={icon} />
                </a>
              </li>
            ))}
          </ul>
        </div>
        {footerNavigation.map(({ label, links }) => (
          <nav key={label} aria-label={`${label} — навігація в підвалі`}>
            <p className="text-lg font-bold">{label}</p>
            <ul className="mt-1 text-sm">
              {links.map(({ label: title, href }) => (
                <li key={href}><Link to={href} className="museum-footer-link">{title}</Link></li>
              ))}
            </ul>
          </nav>
        ))}
      </div>
      <div className="museum-container">
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-museum-mint py-4 text-sm text-museum-pale">
          <p>© 2026 {museumName}.</p>
          <UkraineFlag className="h-auto w-[27px] shrink-0" />
        </div>
      </div>
    </footer>
  )
}
