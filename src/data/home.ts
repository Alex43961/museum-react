import { article } from './articles'
import { pages } from './site'

type Illustration = 'album' | 'document' | 'vessel' | 'coin' | 'museum'

export type EditorialCard = {
  title: string
  category: string
  summary: string
  illustration: Illustration
  demo?: boolean
  publicationDate?: { dateTime: string; label: string }
  link?: { href: string; label: string }
}

export const featuredArticle = {
  title: article.title,
  href: `/articles/${article.slug}`,
  summary: article.paragraphs[0],
}

export const highlights = [
  {
    title: 'Експозиції музею',
    summary: 'Окремий розділ для знайомства з музейними експозиціями.',
    href: pages.expositions.href,
    link: 'До експозицій',
    number: '01',
    illustration: 'museum',
  },
  {
    title: 'Виставки та заходи',
    summary: 'Анонси виставок і заходів з’являться після підтвердження.',
    href: pages.exhibitions.href,
    link: 'До виставок',
    number: '02',
    illustration: 'album',
  },
]

export const news: EditorialCard[] = [
  {
    title: 'Новини музею',
    category: 'Новина',
    summary: 'Зразок картки для новин музею.',
    illustration: 'document',
    demo: true,
  },
  {
    title: 'Анонс виставки',
    category: 'Виставка',
    summary: 'Зразок картки для анонсів виставок.',
    illustration: 'album',
    demo: true,
  },
  {
    title: 'Анонс музейного заходу',
    category: 'Подія',
    summary: 'Зразок картки для майбутніх заходів.',
    illustration: 'museum',
    demo: true,
  },
]

export const rubrics: EditorialCard[] = [
  {
    title: 'Вулицями рідного міста',
    category: 'Рубрика',
    summary: 'Матеріали про вулиці, будівлі та міський простір.',
    illustration: 'museum',
  },
  {
    title: 'Історія одного експоната',
    category: 'Рубрика',
    summary: 'Окремий предмет і запитання, які він допомагає поставити.',
    illustration: 'vessel',
  },
  {
    title: 'Видатні особистості',
    category: 'Рубрика',
    summary: 'Біографічні матеріали про людей, пов’язаних із містом.',
    illustration: 'document',
  },
  {
    title: 'Що може розповісти фотографія',
    category: 'Рубрика',
    summary: 'Як розглядати світлини й помічати деталі.',
    illustration: 'album',
    link: { href: featuredArticle.href, label: 'Читати матеріал' },
  },
]

export const collections: EditorialCard[] = [
  {
    title: 'Археологія',
    category: 'Колекція',
    summary: 'Приклад категорії для археологічних матеріалів.',
    illustration: 'vessel',
    demo: true,
  },
  {
    title: 'Етнографія',
    category: 'Колекція',
    summary: 'Приклад категорії для матеріалів про побут і традиції.',
    illustration: 'album',
    demo: true,
  },
  {
    title: 'Нумізматика',
    category: 'Колекція',
    summary: 'Приклад категорії для монет та інших нумізматичних матеріалів.',
    illustration: 'coin',
    demo: true,
  },
]

export const branches: EditorialCard[] = [
  {
    title: 'Меморіальний музей-квартира Ганни Світличної',
    category: 'Філія',
    summary: 'Докладна інформація про філію готується до публікації.',
    illustration: 'museum',
    link: { href: pages.branches.href, label: 'До розділу філій' },
  },
]

export const visitDetails = [
  { title: 'Графік роботи', href: pages.hours.href, summary: pages.hours.summary },
  { title: 'Послуги', href: pages.services.href, summary: 'Перелік послуг уточнюється.' },
  { title: pages.excursions.label, href: pages.excursions.href, summary: pages.excursions.summary },
  { title: pages.contacts.label, href: pages.contacts.href, summary: pages.contacts.summary },
]
