const reserved = new Set(['category', 'search', 'feed', 'sitemap', 'preview', 'new', 'trash', 'admin', 'api', 'assets'])
const ukrainian = new Map(Object.entries({
  а: 'a', б: 'b', в: 'v', г: 'h', ґ: 'g', д: 'd', е: 'e', є: 'ie', ж: 'zh', з: 'z',
  и: 'y', і: 'i', ї: 'i', й: 'i', к: 'k', л: 'l', м: 'm', н: 'n', о: 'o', п: 'p',
  р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'kh', ц: 'ts', ч: 'ch', ш: 'sh', щ: 'shch',
  ю: 'iu', я: 'ia',
}))
const initial = new Map(Object.entries({ є: 'ye', ї: 'yi', й: 'y', ю: 'yu', я: 'ya' }))

export function isReservedSlug(slug: string) {
  return reserved.has(slug)
}

export function suggestSlug(name: string) {
  const letters = Array.from(name.normalize('NFC').toLowerCase())
  let slug = ''
  let wordStart = true
  for (let i = 0; i < letters.length; i++) {
    const char = letters[i]
    if (char === 'ь' || char === "'" || char === '’' || char === 'ʼ') continue
    let transliterated = (wordStart ? initial.get(char) : undefined) ?? ukrainian.get(char)
    if (char === 'з' && letters[i + 1] === 'г') {
      transliterated = 'zgh'
      i++
    }
    if (transliterated || /^[a-z0-9]$/.test(char)) {
      slug += transliterated ?? char
      wordStart = false
    } else if (!wordStart) {
      slug += '-'
      wordStart = true
    }
  }
  const candidate = slug.slice(0, 100).replace(/-+$/, '')
  return isReservedSlug(candidate) ? '' : candidate
}

export function slugCandidates(slug: string) {
  return Array.from({ length: 100 }, (_, index) => {
    const suffix = `-${index + 2}`
    return slug.slice(0, 100 - suffix.length).replace(/-+$/, '') + suffix
  }).filter((candidate) => !isReservedSlug(candidate))
}
