import { localDeadline } from './countdown.ts'

export type Role = 'user' | 'editor' | 'admin'
export type User = { id: string; displayName: string; role: Role; email?: string }
export type Session =
  | { state: 'mfa_pending' }
  | { state: 'mfa_recovery'; expiresAt?: string; localExpiresAt?: number; setupMode?: 'initial' | 'recovery' }
  | { state: 'authenticated'; user: User }
export type SessionReply = Session & { csrfToken: string }
export type SessionItem = { id: string; createdAt: string; lastSeenAt: string; expiresAt: string; current: boolean }
export type AdminUser = Omit<User, 'displayName'> & {
  displayName: string | null; email: string; emailVerifiedAt: string | null; blockedAt: string | null; createdAt: string
}

export function asSession(raw: unknown): Session {
  if (typeof raw === 'object' && raw !== null && 'state' in raw) {
    if (raw.state === 'mfa_pending') return { state: raw.state }
    if (raw.state === 'mfa_recovery') {
      const expiresAt = 'expiresAt' in raw && typeof raw.expiresAt === 'string' &&
        Number.isFinite(Date.parse(raw.expiresAt)) ? raw.expiresAt : undefined
      const setupMode = 'setupMode' in raw && (raw.setupMode === 'initial' || raw.setupMode === 'recovery') ? raw.setupMode : undefined
      const serverTime = 'serverTime' in raw && typeof raw.serverTime === 'string' ? raw.serverTime : undefined
      return { state: raw.state, ...(expiresAt && { expiresAt, localExpiresAt: localDeadline(expiresAt, serverTime) }),
        ...(setupMode && { setupMode }) }
    }
    if (raw.state === 'authenticated' && 'user' in raw && typeof raw.user === 'object' && raw.user !== null) {
      const { user } = raw
      if ('id' in user && typeof user.id === 'string' && 'displayName' in user && typeof user.displayName === 'string' &&
        'role' in user && (user.role === 'user' || user.role === 'editor' || user.role === 'admin')) {
        const email = 'email' in user && typeof user.email === 'string' ? user.email : undefined
        return { state: 'authenticated', user: { id: user.id, displayName: user.displayName, role: user.role, ...(email && { email }) } }
      }
    }
  }
  throw new ApiError(503, 'auth_unavailable')
}

export class ApiError extends Error {
  readonly status: number
  readonly code: string
  readonly retryAfter?: number

  constructor(status: number, code: string, retryAfter?: number) {
    super(code)
    this.status = status
    this.code = code
    this.retryAfter = retryAfter
  }
}

const messages = new Map([
  ['invalid_input', 'Перевірте введені дані.'],
  ['invalid_credentials', 'Неправильна електронна адреса або пароль.'],
  ['invalid_token', 'Посилання недійсне або термін його дії минув. Запросіть нове.'],
  ['authentication_required', 'Сеанс завершився. Увійдіть знову.'],
  ['csrf_denied', 'Захист запиту оновлено. Перевірте дію та надішліть її ще раз.'],
  ['context_changed', 'Сеанс змінився. Перевірте дію та повторіть її за потреби.'],
  ['browser_unsupported', 'Для входу скористайтеся сучасним браузером із підтримкою захищеної синхронізації вкладок.'],
  ['mfa_required', 'Спочатку завершіть двофакторну перевірку.'],
  ['mfa_stale', 'Підтвердьте особу кодом із застосунку, а потім повторіть дію.'],
  ['invalid_mfa', 'Код недійсний, уже використаний або прострочений.'],
  ['mfa_enrollment_in_progress', 'Налаштування вже почато в іншому сеансі. Завершіть його там, завершіть той сеанс або зачекайте.'],
  ['forbidden', 'У вас немає дозволу на цю дію.'],
  ['account_blocked', 'Спочатку розблокуйте обліковий запис.'],
  ['account_not_activated', 'Обліковий запис ще не активовано.'],
  ['self_change_forbidden', 'Ця дія недоступна для власного облікового запису.'],
  ['last_active_admin', 'Не можна залишити систему без чинного адміністратора.'],
  ['recovery_not_allowed', 'Для цього облікового запису дозвіл видати не можна.'],
  ['recovery_grant_exists', 'Ще діє раніше виданий дозвіл.'],
  ['recovery_grant_changed', 'Цей дозвіл уже використано, відкликано або його термін дії минув. Оновіть картку.'],
  ['user_not_found', 'Обліковий запис не знайдено.'],
  ['session_not_found', 'Сеанс уже завершено або не знайдено.'],
])

export function errorText(error: unknown) {
  if (error instanceof ApiError) {
    if (error.status === 429) return error.retryAfter
      ? `Забагато спроб. Спробуйте через ${error.retryAfter} с.`
      : 'Забагато спроб. Спробуйте пізніше.'
    if (error.status === 503) return 'Сервіс тимчасово недоступний. Спробуйте пізніше.'
    return messages.get(error.code) ?? 'Не вдалося виконати запит.'
  }
  return 'Не вдалося виконати запит.'
}

type Options = {
  method?: 'POST' | 'PATCH' | 'DELETE'; body?: object; csrf?: string; recover?: boolean; anonymous?: boolean
}

export function createApi(send: typeof fetch = fetch) {
  return async function request<T>(path: `/${string}`, options: Options = {}): Promise<T> {
    const target = new URL(`/api/v1${path}`, 'https://museum.invalid')
    if (target.origin !== 'https://museum.invalid' || !target.pathname.startsWith('/api/v1/') || target.hash) {
      throw new ApiError(400, 'invalid_input')
    }
    const { method, body, csrf, recover, anonymous } = options
    const headers = {
      Accept: 'application/json',
      ...(method && { 'X-Museum-Request': '1' }),
      ...(body && { 'Content-Type': 'application/json' }),
      ...(csrf && { 'X-CSRF-Token': csrf }),
      ...(recover && { 'X-Museum-Recover-Session': '1' }),
    }
    let response: Response
    try {
      response = await send(target.pathname + target.search, {
        method, headers, body: body && JSON.stringify(body), redirect: 'error',
        credentials: anonymous ? 'omit' : 'same-origin', cache: 'no-store', referrerPolicy: 'no-referrer',
        signal: AbortSignal.timeout(15_000),
      })
    } catch {
      throw new ApiError(503, 'auth_unavailable')
    }
    if (response.status === 204) return undefined as T
    const result = await response.json().catch(() => null)
    if (!response.ok) {
      const delay = Number(response.headers.get('Retry-After'))
      const code = typeof result?.code === 'string' && messages.has(result.code) ? result.code : 'request_failed'
      throw new ApiError(response.status, code, Number.isSafeInteger(delay) && delay > 0 ? delay : undefined)
    }
    if (result === null) throw new ApiError(503, 'auth_unavailable')
    return result as T
  }
}

export const request = createApi()
