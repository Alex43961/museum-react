import { randomUUID } from 'node:crypto'
import { expect } from '@playwright/test'
import { totpCode } from '../../server/dist/src/auth/totp.js'
import { totpQr } from '../../src/auth/qr.ts'
import { origin } from '../museum.mjs'
import { test } from './fixture.mjs'

const password = 'fixture password for museum browser tests'
const newPassword = 'another fixture password for browser tests'
const sessionCookie = '__Host-museum-session'
const account = (label) => ({ name: label, email: `${randomUUID()}@example.test` })

async function privateAction(action) {
  try { return await action() } catch { throw new Error('A confidential browser step failed; input and response omitted.') }
}

async function mailLink(museum, email, kind) {
  let message
  await expect.poll(() => {
    message ??= museum.smtp.take(email)
    return Boolean(message)
  }, { timeout: 12_000 }).toBe(true)
  const link = message.match(/https:\/\/localhost:\d+\/api\/v1\/auth\/(?:email\/confirm|password\/reset)#token=[A-Za-z0-9_-]{43}/u)?.[0]
  if (!link || new URL(link).origin !== origin || new URL(link).pathname !== `/api/v1/auth/${kind}`) throw new Error('Expected a local email link.')
  return link
}

async function openMailLink(page, link, kind) {
  const response = page.waitForResponse((value) => new URL(value.url()).pathname === `/api/v1/auth/${kind}` && value.request().method() === 'GET')
  await privateAction(async () => {
    await page.evaluate((url) => { window.location.assign(url) }, link)
    if (!(await response).ok()) throw new Error('Mail page did not load')
  })
  await expect.poll(() => new URL(page.url()).hash === '').toBe(true)
}

async function register(page, museum, user) {
  await page.goto('/register')
  await page.getByLabel('Електронна адреса', { exact: true }).fill(user.email)
  await page.getByRole('button', { name: 'Надіслати лист', exact: true }).click()
  await expect(page.getByRole('status')).toContainText('Якщо для цієї адреси')
  const link = await mailLink(museum, user.email, 'email/confirm')
  await openMailLink(page, link, 'email/confirm')
  await expect(page.getByRole('heading', { name: 'Підтвердження електронної пошти' })).toBeVisible()
  await page.getByLabel('Ім’я', { exact: true }).fill(user.name)
  await privateAction(() => page.getByLabel('Новий пароль').fill(password))
  await page.getByRole('button', { name: 'Зберегти', exact: true }).click()
  await expect(page.getByRole('status')).toContainText('пошту підтверджено')
  await page.getByRole('link', { name: 'Перейти до входу' }).click()
  await expect(page).toHaveURL(`${origin}/login`)
}

async function login(page, user, supplied = password) {
  await page.goto('/login')
  await page.getByLabel('Електронна адреса', { exact: true }).fill(user.email)
  await privateAction(() => page.getByLabel('Пароль', { exact: true }).fill(supplied))
  await page.getByRole('button', { name: 'Увійти', exact: true }).click()
}

async function logout(page) {
  const navigation = page.getByRole('navigation', { name: 'Обліковий запис' })
  const toggle = navigation.getByRole('button', { name: 'Обліковий запис' })
  await toggle.click()
  await navigation.getByRole('button', { name: 'Вийти', exact: true }).click()
  await expect(navigation.getByRole('link', { name: 'Увійти', exact: true })).toBeVisible()
}

function totpOutput(secret, time) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  if (!/^[A-Z2-7]{32}$/u.test(secret)) throw new Error('Invalid test authenticator seed')
  const bits = [...secret].map((char) => alphabet.indexOf(char).toString(2).padStart(5, '0')).join('')
  const bytes = Buffer.from(bits.match(/.{8}/gu).map((byte) => Number.parseInt(byte, 2)))
  return totpCode(bytes, BigInt(Math.floor(time / 30_000)))
}

async function code(page, museum, secret, button) {
  await privateAction(() => page.getByLabel('Шестизначний код', { exact: true }).fill(totpOutput(secret, museum.now())))
  await page.getByRole('button', { name: button, exact: true }).click()
}

async function redeem(page, method, value) {
  await expect(page).toHaveURL(`${origin}/mfa`)
  await page.getByRole('button', { name: method, exact: true }).click()
  await privateAction(() => page.getByLabel(method, { exact: true }).fill(value))
  await page.getByRole('button', { name: 'Продовжити', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Налаштування двофакторного захисту' })).toBeVisible()
  await expect(page.getByRole('timer')).toBeVisible()
}

async function enroll(page, museum, elapsedMinutes = 0) {
  const enrollment = page.waitForResponse((response) =>
    new URL(response.url()).pathname === '/api/v1/auth/mfa/enroll' && response.request().method() === 'POST')
  const external = []
  const record = (request) => { if (new URL(request.url()).origin !== origin) external.push(true) }
  page.on('request', record)
  let secret
  try {
    await page.getByRole('button', { name: 'Почати налаштування', exact: true }).click()
    await expect(page.getByRole('img', { name: 'QR-код для налаштування TOTP' })).toBeVisible()
    const { uri } = await (await enrollment).json()
    const path = await page.locator('svg[aria-label="QR-код для налаштування TOTP"] path').getAttribute('d')
    expect(path === totpQr(uri)?.path).toBe(true)
    expect(external.length).toBe(0)
    secret = await page.locator('pre').textContent()
    expect(secret === new URL(uri).searchParams.get('secret')).toBe(true)
  } finally {
    page.off('request', record)
  }
  if (elapsedMinutes > 0) museum.advance(elapsedMinutes * 60_000)
  await code(page, museum, secret, 'Підтвердити новий захист')
  await expect(page.getByRole('heading', { name: 'Нові резервні коди' })).toBeVisible()
  await expect(page.getByRole('img', { name: 'QR-код для налаштування TOTP' })).toHaveCount(0)
  const [backup] = (await page.locator('pre').textContent()).trim().split('\n')
  expect(/^(?:[a-f0-9]{8}-){3}[a-f0-9]{8}$/u.test(backup)).toBe(true)
  await noWebSecrets(page)
  await page.getByRole('link', { name: 'Збережено, до кабінету' }).click()
  await expect(page.getByRole('heading', { name: 'Мій кабінет' })).toBeVisible()
  await expect(page.locator('pre')).toHaveCount(0)
  return { secret, backup }
}

async function noWebSecrets(page) {
  expect(await page.evaluate(() => ({
    local: localStorage.length, session: sessionStorage.length,
    credentialsVisible: /__Host-museum-(session|csrf)=/u.test(document.cookie),
  }))).toEqual({ local: 0, session: 0, credentialsVisible: false })
}

async function checkMobileAccountNavigation(page, allowedLink) {
  const previousViewport = page.viewportSize()
  await page.setViewportSize({ width: 320, height: 640 })
  try {
    const navigation = page.getByRole('navigation', { name: 'Обліковий запис' })
    const toggle = navigation.getByRole('button', { name: 'Обліковий запис' })
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(navigation.getByRole('link', { name: 'Мій кабінет' })).toBeHidden()
    await toggle.focus()
    await page.keyboard.press('Enter')
    await expect(navigation.getByRole('link', { name: 'Мій кабінет' })).toBeVisible()
    await expect(navigation.getByRole('button', { name: 'Вийти' })).toBeVisible()
    for (const name of ['Редактор статей', 'Користувачі']) {
      await expect(navigation.getByRole('link', { name })).toHaveCount(name === allowedLink ? 1 : 0)
    }
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
    await page.keyboard.press('Tab')
    await expect(navigation.getByRole('link', { name: 'Мій кабінет' })).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(toggle).toBeFocused()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  } finally {
    await page.setViewportSize(previousViewport)
  }
}

test('email registration, authenticated profile, secure cookie, logout and password reset', async ({ page, museum }) => {
  const user = account('Відвідувач')
  await register(page, museum, user)
  await login(page, user)
  await expect(page).toHaveURL(`${origin}/account`)
  await expect(page.getByText(user.email, { exact: true })).toBeVisible()
  await checkMobileAccountNavigation(page)
  const cookie = (await page.context().cookies(origin)).find(({ name }) => name === sessionCookie)
  expect(Boolean(cookie?.secure && cookie?.httpOnly && cookie?.sameSite === 'Lax' && cookie?.path === '/')).toBe(true)
  await noWebSecrets(page)
  await page.reload()
  await expect(page.getByText(user.name, { exact: true })).toBeVisible()
  await logout(page)
  await page.goto('/password/forgot')
  await page.getByLabel('Електронна адреса', { exact: true }).fill(user.email)
  await page.getByRole('button', { name: 'Надіслати лист', exact: true }).click()
  await openMailLink(page, await mailLink(museum, user.email, 'password/reset'), 'password/reset')
  await privateAction(() => page.getByLabel('Новий пароль').fill(newPassword))
  await page.getByRole('button', { name: 'Зберегти', exact: true }).click()
  await expect(page.getByRole('status')).toContainText('Пароль змінено')
  expect((await page.context().cookies(origin)).some(({ name }) => name === sessionCookie)).toBe(false)
  await login(page, user)
  await expect(page.getByRole('alert')).toContainText('Неправильна електронна адреса або пароль')
  await login(page, user, newPassword)
  await expect(page).toHaveURL(`${origin}/account`)
})

test('bootstrap, QR/TOTP, role boundaries, editor grant, recovery and MFA expiry', async ({ page, browser, museum }) => {
  const admin = account('Перший адміністратор')
  const editor = account('Редактор музею')
  const editorContext = await browser.newContext({ baseURL: origin, ignoreHTTPSErrors: false })
  try {
    const editorial = await editorContext.newPage()
    await register(page, museum, admin)
    const bootstrap = await museum.issueAdminGrant(admin.email)
    await login(page, admin)
    await redeem(page, 'Одноразовий дозвіл', bootstrap)
    await page.goto('/account')
    await expect(page).toHaveURL(`${origin}/mfa`)
    const factor = await enroll(page, museum, 59)
    await logout(page)
    museum.advance(30_000)
    await login(page, admin)
    await expect(page).toHaveURL(`${origin}/mfa`)
    await code(page, museum, factor.secret, 'Продовжити')
    await expect(page).toHaveURL(`${origin}/account`)
    await checkMobileAccountNavigation(page, 'Користувачі')
    await page.goto('/admin/articles')
    await expect(page.getByRole('heading', { name: 'Доступ обмежено' })).toBeVisible()
    await register(editorial, museum, editor)
    await page.goto('/admin/users')
    await page.getByRole('link', { name: editor.name, exact: true }).click()
    await expect(page.getByRole('heading', { name: editor.name, exact: true })).toBeVisible()
    await page.getByRole('combobox', { name: 'Роль', exact: true }).selectOption('editor')
    page.on('dialog', (dialog) => { void dialog.accept() })

    const adminWrites = []
    page.on('request', (request) => {
      const { pathname } = new URL(request.url())
      if (pathname.startsWith('/api/v1/admin/users/') && request.method() !== 'GET') adminWrites.push(pathname)
    })
    const button = (name) => page.getByRole('button', { name, exact: true })
    async function requireMfa(name, operation, advance = true) {
      if (advance) museum.advance(301_000)
      await button(name).click()
      await expect(page.getByText(operation, { exact: true })).toBeVisible()
    }
    const roleOperation = `Змінити роль на «Редактор» — ${editor.email}`
    await requireMfa('Змінити роль', roleOperation)
    await button('Скасувати дію').click()
    await expect(button('Підтвердити особу')).toHaveCount(0)
    await requireMfa('Змінити роль', roleOperation, false)
    await page.getByRole('combobox', { name: 'Роль', exact: true }).selectOption('admin')
    await expect(button('Підтвердити особу')).toHaveCount(0)
    await page.getByRole('combobox', { name: 'Роль', exact: true }).selectOption('editor')
    await requireMfa('Змінити роль', roleOperation, false)
    await privateAction(() => page.getByLabel('Шестизначний код').fill(totpOutput(factor.secret, museum.now() + 90_000)))
    await button('Підтвердити особу').click()
    await expect(page.getByRole('alert')).toContainText('Код недійсний')
    await expect(button('Підтвердити особу')).toHaveCount(0)
    await expect(button('Змінити роль')).toBeEnabled()
    await requireMfa('Змінити роль', roleOperation, false)
    await privateAction(() => page.getByLabel('Шестизначний код').fill(totpOutput(factor.secret, museum.now())))
    await page.evaluate(() => {
      const form = document.querySelector('#reauth-code').form
      form.requestSubmit()
      form.requestSubmit()
    })
    await expect(page.getByText('Роль змінено.', { exact: true })).toBeVisible()
    expect(adminWrites.filter((path) => path.endsWith('/role'))).toHaveLength(5)

    await requireMfa('Заблокувати', `Заблокувати обліковий запис — ${editor.email}`)
    await code(page, museum, factor.secret, 'Підтвердити особу')
    await expect(button('Розблокувати')).toBeVisible()
    await requireMfa('Розблокувати', `Розблокувати обліковий запис — ${editor.email}`)
    museum.dropNextAdminStatusResponse()
    await code(page, museum, factor.secret, 'Підтвердити особу')
    await expect(page.getByRole('alert')).toContainText('Не вдалося підтвердити результат')
    await page.reload()
    await expect(button('Заблокувати')).toBeVisible()
    expect(adminWrites.filter((path) => path.endsWith('/status'))).toHaveLength(4)

    await requireMfa('Завершити всі сеанси', `Завершити всі сеанси — ${editor.email}`)
    const card = page.url()
    await page.getByRole('link', { name: 'До списку користувачів' }).click()
    await page.goto(card)
    await expect(button('Підтвердити особу')).toHaveCount(0)
    await requireMfa('Завершити всі сеанси', `Завершити всі сеанси — ${editor.email}`, false)
    await code(page, museum, factor.secret, 'Підтвердити особу')
    await expect(page.getByText('Завершено сеансів: 0.', { exact: true })).toBeVisible()

    await page.clock.install({ time: museum.now() + 7_200_000 })
    await page.getByRole('checkbox', { name: 'Особу користувача перевірено' }).check()
    await requireMfa('Видати дозвіл відновлення MFA', `Видати одноразовий дозвіл — ${editor.email}`)
    await code(page, museum, factor.secret, 'Підтвердити особу')
    await expect(page.getByRole('timer')).toContainText('60:00')
    await expect(page.getByRole('alert')).toContainText('Скопіюйте дозвіл зараз')
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin })
    await button('Копіювати').click()
    await expect(page.getByText('Скопійовано.', { exact: false })).toBeVisible()
    const firstGrant = await page.locator('pre').textContent()
    const copied = await privateAction(() => page.evaluate(async (value) => {
      const matches = (await navigator.clipboard.readText()) === value
      await navigator.clipboard.writeText('')
      return matches
    }, firstGrant))
    expect(copied).toBe(true)
    await page.clock.fastForward(31_000)
    await page.clock.setSystemTime(museum.now() - 7_200_000)
    await expect(page.getByRole('timer')).toContainText(/59:2[0-9]/u)
    await page.reload()
    await expect(button('Відкликати дозвіл')).toBeVisible()
    await expect(page.locator('pre')).toHaveCount(0)

    await requireMfa('Відкликати дозвіл', `Відкликати одноразовий дозвіл — ${editor.email}`)
    await code(page, museum, factor.secret, 'Підтвердити особу')
    await expect(page.getByText('Дозвіл відкликано.', { exact: true })).toBeVisible()

    await page.getByRole('checkbox', { name: 'Особу користувача перевірено' }).check()
    await button('Видати дозвіл відновлення MFA').click()
    await expect(page.getByRole('timer')).toContainText('60:00')
    await page.getByRole('checkbox', { name: 'Особу користувача перевірено' }).check()
    await requireMfa('Замінити дозвіл відновлення MFA', `Замінити одноразовий дозвіл — ${editor.email}`)
    await code(page, museum, factor.secret, 'Підтвердити особу')
    await expect(page.getByRole('checkbox', { name: 'Особу користувача перевірено' })).not.toBeChecked()
    const grant = await page.locator('pre').textContent()
    await noWebSecrets(page)
    await button('Приховати дозвіл').click()
    await expect(page.locator('pre')).toHaveCount(0)
    await page.clock.fastForward(3600_000)
    await expect(page.getByRole('timer')).toHaveCount(0)

    await login(editorial, editor)
    await expect(editorial).toHaveURL(`${origin}/mfa`)
    await editorial.getByRole('button', { name: 'Одноразовий дозвіл', exact: true }).click()
    await privateAction(() => editorial.getByLabel('Одноразовий дозвіл', { exact: true }).fill(firstGrant))
    await editorial.getByRole('button', { name: 'Продовжити', exact: true }).click()
    await expect(editorial.getByRole('alert')).toContainText('Код недійсний')
    await redeem(editorial, 'Одноразовий дозвіл', grant)
    const editorFactor = await enroll(editorial, museum, 30)
    await checkMobileAccountNavigation(editorial, 'Редактор статей')
    await editorial.goto('/admin/users')
    await expect(editorial.getByRole('heading', { name: 'Доступ обмежено' })).toBeVisible()
    await editorial.goto('/admin/articles')
    await expect(editorial.getByRole('heading', { name: 'Редактор статті' })).toBeVisible()
    await expect(editorial.locator('[contenteditable="true"][aria-label="Текст статті"]')).toBeVisible()
    await editorial.setViewportSize({ width: 320, height: 640 })
    await expect.poll(() => editorial.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
    await editorial.getByLabel('Заголовок', { exact: true }).fill('і\u0308👨‍👩‍👧‍👦')
    await expect(editorial.getByText('Символів: 2', { exact: true })).toBeVisible()
    await editorial.getByLabel('Заголовок', { exact: true }).fill('Чернетка для перевірки')
    await editorial.getByRole('button', { name: 'Попередній перегляд' }).click()
    await expect(editorial.getByRole('heading', { name: 'Чернетка для перевірки' })).toBeVisible()
    await editorial.getByRole('button', { name: 'До редагування' }).click()
    await expect(editorial.getByLabel('Заголовок', { exact: true })).toHaveValue('Чернетка для перевірки')
    await editorial.goto('/account')
    await logout(editorial)
    await login(editorial, editor)
    await redeem(editorial, 'Резервний код', editorFactor.backup)
    await expect(editorial.getByText('Відновлення чинного двофакторного захисту.', { exact: true })).toBeVisible()
    await enroll(editorial, museum)
    await logout(editorial)
    await login(editorial, editor)
    await expect(editorial).toHaveURL(`${origin}/mfa`)
    museum.advance(301_000)
    await code(editorial, museum, editorFactor.secret, 'Продовжити')
    await expect(editorial.getByRole('heading', { name: 'Сеанс перевірки завершився' })).toBeVisible()
    const backToLogin = await editorial.getByRole('link', { name: 'До входу', exact: true }).boundingBox()
    expect(backToLogin?.width).toBeGreaterThanOrEqual(44)
    expect(backToLogin?.height).toBeGreaterThanOrEqual(44)

    await login(page, admin)
    await expect(page).toHaveURL(`${origin}/mfa`)
    await code(page, museum, factor.secret, 'Продовжити')
    await expect(page).toHaveURL(`${origin}/account`)
    await page.goto('/admin/users')
    await page.getByRole('link', { name: admin.name, exact: true }).click()
    await requireMfa('Завершити всі сеанси', `Завершити всі сеанси — ${admin.email}`)
    await code(page, museum, factor.secret, 'Підтвердити особу')
    await expect(page).toHaveURL(`${origin}/login`)
  } finally {
    await editorContext.close()
  }
})

test('session management and delayed read cannot restore a logged-out tab', async ({ page, browser, museum }) => {
  const user = account('Керування сеансами')
  await register(page, museum, user)
  await login(page, user)
  await expect(page).toHaveURL(`${origin}/account`)
  const remote = await browser.newContext({ baseURL: origin, ignoreHTTPSErrors: false })
  try {
    const remotePage = await remote.newPage()
    await login(remotePage, user)
    await expect(remotePage).toHaveURL(`${origin}/account`)
    await page.reload()
    await expect(page.getByText('Інший сеанс', { exact: true })).toBeVisible()
    page.on('dialog', (dialog) => { void dialog.accept() })
    await page.getByRole('listitem').filter({ hasText: 'Інший сеанс' }).getByRole('button', { name: 'Завершити сеанс' }).click()
    await expect(page.getByText('Інший сеанс', { exact: true })).toHaveCount(0)
    await remotePage.reload()
    await expect(remotePage).toHaveURL(`${origin}/login`)
    await login(remotePage, user)
    await expect(remotePage).toHaveURL(`${origin}/account`)
    await page.reload()
    await page.getByRole('button', { name: 'Завершити решту сеансів' }).click()
    await expect(page.getByText('Інший сеанс', { exact: true })).toHaveCount(0)
    await remotePage.reload()
    await expect(remotePage).toHaveURL(`${origin}/login`)

    const tab = await page.context().newPage()
    const paused = museum.pauseSessionRead()
    const late = tab.waitForResponse((response) => new URL(response.url()).pathname === '/api/v1/me/sessions')
      .then((response) => response.status(), () => 0)
    try {
      await tab.goto('/account')
      await expect(tab.getByText('Завантажуємо сеанси…', { exact: true })).toBeVisible()
      expect(await paused.sent).toBe(200)
      await logout(page)
      await expect(tab).toHaveURL(`${origin}/login`)
    } finally { paused.release() }
    expect(await late).toBe(200)
    await expect(tab.getByRole('heading', { name: 'Вхід' })).toBeVisible()
    await expect(tab.getByText(user.email, { exact: true })).toHaveCount(0)
  } finally {
    await remote.close()
  }
})

test('invalid cookie recovery and login serialize across tabs; missing browser features fail safely', async ({ page, browser, museum }) => {
  const user = account('Кілька вкладок')
  await register(page, museum, user)
  await page.context().addCookies([{
    name: sessionCookie, value: 'not-a-real-session', url: origin, secure: true, httpOnly: true, sameSite: 'Lax',
  }])
  const tab = await page.context().newPage()
  let release
  let intercepted
  const gate = new Promise((resolve) => { release = resolve })
  const recovery = new Promise((resolve) => { intercepted = resolve })
  await tab.route('**/api/v1/auth/csrf', async (route) => {
    if (route.request().headers()['x-museum-recover-session'] === '1') {
      intercepted()
      await gate
    }
    await route.continue()
  })
  await tab.goto('/login')
  try {
    await recovery
    await page.getByLabel('Електронна адреса', { exact: true }).fill(user.email)
    await privateAction(() => page.getByLabel('Пароль', { exact: true }).fill(password))
    await page.getByRole('button', { name: 'Увійти', exact: true }).click()
    await expect.poll(() => page.evaluate(async () => (await navigator.locks.query()).pending?.some(({ name }) => name === 'museum:session'))).toBe(true)
  } finally { release() }
  await expect(page).toHaveURL(`${origin}/account`)
  await expect(tab).toHaveURL(`${origin}/account`)
  expect((await page.context().cookies(origin)).some(({ name, value }) => name === sessionCookie && value !== 'not-a-real-session')).toBe(true)
  await noWebSecrets(page)

  for (const missing of ['locks', 'BroadcastChannel']) {
    const limited = await browser.newContext({ baseURL: origin, ignoreHTTPSErrors: false })
    try {
      await limited.addInitScript((feature) => {
        Object.defineProperty(feature === 'locks' ? navigator : window, feature, { value: undefined })
      }, missing)
      const restricted = await limited.newPage()
      const mutations = []
      restricted.on('request', (request) => {
        if (new URL(request.url()).pathname === '/api/v1/auth/csrf' || request.method() === 'POST') mutations.push(true)
      })
      if (missing === 'locks') {
        await restricted.goto('/login')
        await expect(restricted.getByRole('heading', { name: 'Не вдалося перевірити сеанс' })).toBeVisible()
        await expect(restricted.getByRole('button', { name: 'Увійти', exact: true })).toHaveCount(0)
        expect(mutations.length).toBe(0)
      } else {
        await login(restricted, user)
        await expect(restricted).toHaveURL(`${origin}/account`)
        const second = await limited.newPage()
        await second.goto('/account')
        await expect(second.getByRole('heading', { name: 'Мій кабінет' })).toBeVisible()
        await logout(restricted)
        await second.bringToFront()
        await second.evaluate(() => window.dispatchEvent(new Event('focus')))
        await expect(second).toHaveURL(`${origin}/login`)
      }
    } finally {
      await limited.close()
    }
  }
})

test('public pages remain usable during a session service outage and recover without a manual check', async ({ page, museum }) => {
  expect(museum).toBeDefined()
  await page.clock.install()
  let release
  const delayed = new Promise((resolve) => { release = resolve })
  const sessionPath = '**/api/v1/auth/me'
  await page.route(sessionPath, async (route) => {
    await delayed
    await route.fulfill({ status: 503, json: { code: 'auth_unavailable' } })
  })
  await page.goto('/')
  const header = page.getByRole('banner')
  const signIn = header.getByRole('link', { name: 'Увійти', exact: true })
  try {
    await expect(header.getByRole('status')).toHaveText('Перевіряємо сеанс…')
    await expect(page.getByRole('heading', { name: 'Відкривайте історію Павлограда' })).toBeVisible()
    await expect(signIn).toHaveCount(0)
  } finally {
    release()
  }
  await expect(header.getByRole('status')).toHaveText('Вхід тимчасово недоступний')
  await expect(signIn).toHaveCount(0)
  await expect(header.getByRole('button', { name: 'Перевірити сеанс' })).toHaveCount(0)
  await page.getByRole('main').getByRole('link', { name: 'Читати статтю' }).click()
  await expect(page.getByRole('heading', { name: 'Що розповідають старі фотографії Павлограда' })).toBeVisible()
  await page.unroute(sessionPath)

  await page.clock.fastForward(60_000)
  await expect(signIn).toBeVisible()
  const csrfPath = '**/api/v1/auth/csrf'
  await page.route(csrfPath, (route) => route.abort('connectionfailed'))
  await page.clock.fastForward(60_000)
  await expect(header.getByRole('status')).toHaveText('Вхід тимчасово недоступний')
  await expect(signIn).toHaveCount(0)
  await page.unroute(csrfPath)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect(signIn).toBeVisible()
})

test('a public tab detects idle session expiry without extending the deadline', async ({ page, museum }) => {
  const user = account('Сплив строку сеансу')
  await register(page, museum, user)
  await login(page, user)
  await expect(page).toHaveURL(`${origin}/account`)
  await page.clock.install()
  await page.goto('/')
  const menu = page.getByRole('button', { name: 'Обліковий запис' })
  await expect(menu).toBeVisible()

  const reads = []
  page.on('request', (request) => {
    if (new URL(request.url()).pathname === '/api/v1/auth/me') reads.push(true)
  })
  museum.advance(23 * 3_600_000 + 59 * 60_000)
  const probe = page.waitForResponse((response) => new URL(response.url()).pathname === '/api/v1/auth/csrf')
  await page.clock.fastForward(60_000)
  expect((await probe).status()).toBe(200)
  await expect(menu).toBeVisible()
  expect(reads).toHaveLength(0)

  museum.advance(2 * 60_000)
  await page.clock.fastForward(60_000)
  await expect(page.getByRole('link', { name: 'Увійти', exact: true })).toBeVisible()
  await expect(menu).toHaveCount(0)
  expect((await page.context().cookies(origin)).some(({ name }) => name === sessionCookie)).toBe(false)
})
