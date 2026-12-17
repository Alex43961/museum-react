export const museumName = 'Павлоградський історико-краєзнавчий музей'
export const museumTagline = 'Історія. Культура. Спадщина.'
export const museumAddress = 'м. Павлоград, пров. Музейний, 8'
export const museumPhone = { label: '+380 50 615 16 33', href: 'tel:+380506151633' }
export const museumEmail = { label: 'pavlogradmuseum@i.ua', href: 'mailto:pavlogradmuseum@i.ua' }
export const preliminaryContactsNotice = 'Телефон та електронна пошта — попередні дані.'
export const registryNotice = 'Посилання на колекцію музею в державному реєстрі ще не підтверджено.'
export const socialLinks = [
  { label: 'Telegram', href: 'https://t.me/pavlogradmuseum', icon: 'telegram' },
  { label: 'Facebook', href: 'https://facebook.com/share/g/1Hi5YLRYVg', icon: 'facebook' },
] as const

type PageLink = { label: string; href: string }
type InformationPage = PageLink & {
  summary: string
  address?: string
  links?: readonly PageLink[]
}

export const pages = {
  about: { label: 'Про музей', href: '/museum', summary: 'Опис музею готується до публікації.' },
  branches: { label: 'Філії', href: '/museum/branches', summary: 'Меморіальний музей-квартира Ганни Світличної. Докладна інформація про філію готується до публікації.' },
  collections: { label: 'Колекція', href: '/collection', summary: 'Опис музейної колекції готується до публікації.' },
  expositions: { label: 'Експозиції', href: '/collection/expositions', summary: 'Описи експозицій готуються до публікації.' },
  exhibits: { label: 'Експонати', href: '/collection/exhibits', summary: 'Описи експонатів готуються до публікації.' },
  registry: { label: 'Музейний реєстр', href: '/collection/registry', summary: registryNotice },
  exhibitions: { label: 'Виставки', href: '/events/exhibitions', summary: 'Підтверджені анонси виставок з’являться в цьому розділі.' },
  events: { label: 'Події і заходи', href: '/events', summary: 'Підтверджені анонси заходів з’являться в цьому розділі.' },
  news: { label: 'Новини', href: '/news', summary: 'Новини музею готуються до публікації.' },
  visit: { label: 'Відвідування', href: '/visit', summary: 'Графік роботи й умови відвідування уточнюються.', address: museumAddress },
  services: { label: 'Послуги', href: '/visit/services', summary: 'Перелік послуг уточнюється.' },
  excursions: { label: 'Екскурсії', href: '/visit/excursions', summary: 'Умови замовлення екскурсій уточнюються.' },
  hours: { label: 'Графік роботи музею', href: '/visit/hours', summary: 'Графік роботи ще не опубліковано.' },
  reception: { label: 'Години прийому відвідувачів', href: '/visit/reception', summary: 'Години прийому відвідувачів ще не опубліковано.' },
  contacts: {
    label: 'Контакти', href: '/contacts', address: museumAddress,
    summary: preliminaryContactsNotice,
    links: [museumPhone, museumEmail, ...socialLinks],
  },
  social: {
    label: 'Соціальні мережі', href: '/visit/social', summary: 'Сторінки музею в соціальних мережах:',
    links: socialLinks,
  },
} satisfies Record<string, InformationPage>

type NavigationItem = PageLink | {
  id: string
  label: string
  paths: readonly string[]
  items: readonly PageLink[]
}

const articles = { label: 'Статті', href: '/articles' }

export const navigation: readonly NavigationItem[] = [
  { label: 'Головна', href: '/' },
  { id: 'museum', label: 'Музей', paths: ['/museum'], items: [pages.about, pages.branches] },
  { id: 'collections', label: pages.collections.label, paths: ['/collection'], items: [pages.expositions, pages.exhibits, pages.registry] },
  { id: 'events', label: 'Події', paths: ['/events'], items: [pages.exhibitions, pages.events] },
  articles,
  pages.news,
  {
    id: 'visit', label: 'Відвідувачам', paths: ['/visit', '/contacts'],
    items: [pages.services, pages.hours, pages.reception, pages.contacts, pages.social],
  },
]

export const footerNavigation = [
  { label: 'Музей', links: [pages.about, pages.expositions, pages.exhibits, pages.exhibitions, articles, pages.branches, pages.registry] },
  {
    label: 'Відвідувачам',
    links: [{ ...pages.hours, label: 'Графік роботи' }, pages.services, pages.excursions, pages.events, pages.news, pages.contacts],
  },
]
