import { join } from 'node:path'
import { expect } from '@playwright/test'
import { test } from './fixture.mjs'

test('museum home reflows, supports keyboard navigation and links to existing sections', async ({ page, museum }) => {
  expect(museum).toBeDefined()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/')
  const main = page.getByRole('main')
  const nav = page.getByRole('navigation', { name: 'Основна навігація' })
  const menu = nav.getByRole('button', { name: 'Меню' })
  const home = nav.getByRole('link', { name: 'Головна' })
  const collections = nav.getByRole('button', { name: 'Колекція' })
  const expositions = nav.getByRole('link', { name: 'Експозиції' })
  const flag = page.getByRole('banner').getByRole('img', { name: 'Державний прапор України' })
  const footer = page.getByRole('contentinfo')
  const footerFlag = footer.getByRole('img', { name: 'Державний прапор України' })
  const account = page.getByRole('navigation', { name: 'Обліковий запис' })
  const signIn = account.getByRole('link', { name: 'Увійти', exact: true })
  await expect(signIn).toHaveAttribute('href', '/login')
  await expect(signIn).toBeVisible()
  await expect(page.getByRole('img', { name: 'Герб Павлограда' })).toHaveAttribute('src', '/arms/pavlograd.png')
  await expect(page.locator('link[rel=icon]')).toHaveAttribute('href', '/favicon.ico')
  expect(await page.evaluate(async () => {
    const icon = document.querySelector('link[rel=icon]')
    const response = await fetch(icon.href)
    if (!response.ok) throw new Error('Favicon request failed')
    const image = new Image()
    image.src = icon.href
    await image.decode()
    const entries = new DataView(await response.arrayBuffer())
    if (entries.getUint16(2, true) !== 1) throw new Error('Expected an ICO image')
    return Array.from({ length: entries.getUint16(4, true) }, (_, index) =>
      [entries.getUint8(6 + index * 16), entries.getUint8(7 + index * 16)])
  })).toEqual([[16, 16], [32, 32], [48, 48]])
  await expect(main.getByRole('heading', { level: 1 })).toHaveText('Відкривайте історію Павлограда')
  await expect.poll(() => page.locator('img').evaluateAll((images) =>
    images.every((image) => image.complete && image.naturalWidth > 0))).toBe(true)
  await expect(page.getByRole('img', { name: 'Логотип Павлоградського музею' })).toHaveAttribute('src', '/logo/museum-logo.jpg')
  await expect(page.getByRole('img', { name: 'Малий Державний Герб України' })).toHaveCount(0)
  await expect(home).toBeHidden()

  await page.keyboard.press('Tab')
  await expect(page.getByRole('link', { name: 'Перейти до вмісту' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(main).toBeFocused()
  await menu.focus()
  await page.keyboard.press('Space')
  await expect(menu).toHaveAttribute('aria-expanded', 'true')
  await page.keyboard.press('Tab')
  await expect(home).toBeFocused()
  await expect(home).toHaveAttribute('aria-current', 'page')
  await expect(home).toHaveCSS('outline-style', 'solid')
  await page.keyboard.press('Escape')
  await expect(menu).toBeFocused()
  await expect(home).toBeHidden()

  await page.keyboard.press('Enter')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Tab')
  await expect(nav.getByRole('button', { name: 'Музей', exact: true })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(collections).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(collections).toHaveAttribute('aria-expanded', 'true')
  await page.keyboard.press('Tab')
  await expect(expositions).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(collections).toBeFocused()
  await expect(expositions).toBeHidden()
  await expect(menu).toHaveAttribute('aria-expanded', 'true')
  await page.keyboard.press('Space')
  await page.keyboard.press('Tab')
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/\/collection\/expositions$/u)
  await expect(main.getByRole('heading', { level: 1 })).toHaveText('Експозиції')
  await expect(main).toBeFocused()
  await expect(menu).toHaveAttribute('aria-expanded', 'false')

  await page.goto('/')
  await expect(account.getByRole('link', { name: 'Мій кабінет' })).toHaveCount(0)
  await signIn.focus()
  await expect(signIn).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(main.getByRole('heading', { name: 'Вхід' })).toBeVisible()
  for (const name of ['Забули пароль?', 'Зареєструватися']) {
    const link = main.getByRole('link', { name, exact: true })
    const bounds = await link.boundingBox()
    expect(bounds?.width, name).toBeGreaterThanOrEqual(44)
    expect(bounds?.height, name).toBeGreaterThanOrEqual(44)
    await link.click()
    const back = main.getByRole('link', { name: 'До входу', exact: true })
    const backBounds = await back.boundingBox()
    expect(backBounds?.width).toBeGreaterThanOrEqual(44)
    expect(backBounds?.height).toBeGreaterThanOrEqual(44)
    await back.click()
  }
  await page.goto('/')
  await expect(signIn).toBeVisible()
  await page.evaluate(() => document.fonts.ready.then(() => undefined))
  for (const name of ['Відкривайте історію Павлограда', 'Новини та події', 'Історії та публікації',
    'Музейна колекція', 'Музейний реєстр', 'Філії музею', 'Завітайте до музею']) {
    await expect(main.getByRole('region', { name, exact: true })).toBeVisible()
  }
  for (const width of [320, 360, 390, 640, 768, 1024, 1280, 1440, 1920, 2560]) {
    await page.setViewportSize({ width, height: 900 })
    await expect.poll(() => page.evaluate(() =>
      document.documentElement.scrollWidth - document.documentElement.clientWidth), { message: `viewport ${width}` }).toBe(0)
    if (width >= 768) {
      await expect(menu).toBeHidden()
      await expect(nav.getByRole('link', { name: 'Статті' })).toBeVisible()
      await expect(nav.getByRole('link', { name: 'Новини' })).toBeVisible()
      for (const name of ['Музей', 'Колекція', 'Події', 'Відвідувачам']) {
        await expect(nav.getByRole('button', { name, exact: true })).toBeVisible()
      }
    } else {
      const bounds = await menu.boundingBox()
      expect(bounds?.width).toBeGreaterThanOrEqual(44)
      expect(bounds?.height).toBeGreaterThanOrEqual(44)
    }
    const flagBounds = await flag.boundingBox()
    expect(flagBounds.width).toBe(width >= 640 ? 42 : 30)
    expect(flagBounds.width / flagBounds.height).toBeCloseTo(1.5)
    const footerFlagBounds = await footerFlag.boundingBox()
    expect(footerFlagBounds.width).toBe(27)
    expect(footerFlagBounds.width / footerFlagBounds.height).toBeCloseTo(1.5)
    for (const link of await footer.getByRole('link').all()) {
      const bounds = await link.boundingBox()
      expect(bounds?.width).toBeGreaterThanOrEqual(44)
      expect(bounds?.height).toBeGreaterThanOrEqual(44)
    }
    expect(await page.locator('header img').evaluateAll((images) => images.every((image) =>
      Math.abs(image.width / image.height - image.naturalWidth / image.naturalHeight) < 0.06))).toBe(true)

    expect((await signIn.boundingBox())?.height).toBeGreaterThanOrEqual(44)
    const screenshots = process.env.MUSEUM_DESIGN_SCREENSHOTS
    if (screenshots && [390, 768, 1440].includes(width)) {
      await page.screenshot({ path: join(screenshots, `home-${width}.png`), fullPage: true })
    }
  }

  await page.setViewportSize({ width: 844, height: 390 })
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(844)
  await collections.click()
  await expect(expositions).toBeVisible()
  await nav.getByRole('button', { name: 'Відвідувачам' }).click()
  await expect(expositions).toBeHidden()
  await expect(nav.getByRole('link', { name: 'Години прийому відвідувачів' })).toBeVisible()
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(844)
  await flag.click()
  await expect(nav.getByRole('link', { name: 'Години прийому відвідувачів' })).toBeHidden()
  await page.setViewportSize({ width: 320, height: 640 })
  const zoom = await page.addStyleTag({ content: 'html { font-size: 200%; }' })
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
  await menu.click()
  const visitors = nav.getByRole('button', { name: 'Відвідувачам' })
  await visitors.click()
  await expect(nav.getByRole('link', { name: 'Години прийому відвідувачів' })).toBeVisible()
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
  await menu.click()
  await expect(signIn).toBeVisible()
  await zoom.evaluate((style) => style.remove())

  await main.getByRole('link', { name: 'Читати статтю' }).click()
  await expect(main.getByRole('heading', { level: 1 })).toHaveText('Що розповідають старі фотографії Павлограда')
  await main.getByRole('link', { name: /Усі статті/u }).click()
  await expect(main.getByRole('heading', { level: 1 })).toHaveText('Статті')
  await page.goto('/')
  await main.getByRole('link', { name: 'Плануйте візит' }).click()
  await expect(main.getByRole('heading', { level: 1 })).toHaveText('Відвідування')
})

test.describe('touch navigation', () => {
  test.use({ hasTouch: true, viewport: { width: 360, height: 800 } })

  test('opens nested links and renders each public destination', async ({ page, museum }) => {
    expect(museum).toBeDefined()
    await page.goto('/')
    const nav = page.getByRole('navigation', { name: 'Основна навігація' })
    const menu = nav.getByRole('button', { name: 'Меню' })
    const account = page.getByRole('navigation', { name: 'Обліковий запис' })
    await account.getByRole('link', { name: 'Увійти', exact: true }).tap()
    await expect(page.getByRole('heading', { name: 'Вхід' })).toBeVisible()
    await page.goto('/')
    await menu.tap()
    await nav.getByRole('button', { name: 'Музей', exact: true }).tap()
    await nav.getByRole('link', { name: 'Філії' }).tap()
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Філії')
    await expect(menu).toHaveAttribute('aria-expanded', 'false')

    await menu.tap()
    const destinations = []
    for (const name of ['Музей', 'Колекція', 'Події', 'Відвідувачам']) {
      const group = nav.getByRole('button', { name, exact: true })
      await group.tap()
      const list = await group.getAttribute('aria-controls')
      destinations.push(...await nav.locator(`#${list} a`).evaluateAll((links) =>
        links.map((link) => ({ href: link.getAttribute('href'), title: link.textContent.trim() }))))
    }
    expect(destinations).toHaveLength(12)
    destinations.push({ href: '/news', title: 'Новини' })
    for (const { href, title } of destinations) {
      await page.goto(href)
      await expect(page.getByRole('heading', { level: 1 })).toHaveText(title)
      await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(360)
    }
    await page.goto('/')
    const footer = page.getByRole('contentinfo')
    await expect(footer.getByRole('link', { name: 'Telegram' })).toHaveAttribute('href', 'https://t.me/pavlogradmuseum')
    await expect(footer.getByRole('link', { name: 'Facebook' })).toHaveAttribute('href', 'https://facebook.com/share/g/1Hi5YLRYVg')
    await expect(footer.getByRole('link', { name: 'Музейний реєстр' })).toHaveAttribute('href', '/collection/registry')
    await expect(footer.getByRole('link', { name: '+380 50 615 16 33' })).toHaveAttribute('href', 'tel:+380506151633')
    await expect(footer.getByRole('link', { name: 'pavlogradmuseum@i.ua' })).toHaveAttribute('href', 'mailto:pavlogradmuseum@i.ua')
    await expect(footer.getByText('Телефон та електронна пошта — попередні дані.')).toBeVisible()
    await expect(footer.getByText('Портфоліо-проєкт')).toHaveCount(0)
    await footer.getByRole('link', { name: 'Екскурсії' }).tap()
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Екскурсії')
  })
})
