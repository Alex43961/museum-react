import { createHash } from 'node:crypto'

const script = `
const form = document.querySelector('form');
const message = document.querySelector('output');
const submit = form.querySelector('button');
const login = document.querySelector('#login');
let token = new URLSearchParams(location.hash.slice(1)).get('token');
history.replaceState(null, '', location.pathname);
if (token) {
  submit.disabled = false;
} else {
  message.textContent = 'Посилання неповне. Відкрийте його з листа.';
}
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!token || submit.disabled) return;
  const body = Object.fromEntries(new FormData(form));
  body.token = token;
  submit.disabled = true;
  try {
    const response = await fetch(location.pathname, {
      method: 'POST', credentials: 'omit', redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'X-Museum-Request': '1' },
      body: JSON.stringify(body),
    });
    if (response.ok) {
      token = null;
      form.reset();
      form.hidden = true;
      message.textContent = form.dataset.success;
      login.hidden = false;
      return;
    }
    const result = await response.json();
    message.textContent = result.code === 'invalid_token'
      ? 'Посилання недійсне або термін його дії минув.'
      : result.code === 'invalid_input' ? 'Перевірте ім’я та довжину пароля.'
      : 'Не вдалося завершити запит. Спробуйте пізніше.';
  } catch {
    message.textContent = 'Не вдалося завершити запит. Спробуйте пізніше.';
  }
  submit.disabled = false;
});
`

export const landingCsp = "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'; " +
  `connect-src 'self'; script-src 'sha256-${createHash('sha256').update(script).digest('base64')}'`

export function authLanding(verify: boolean) {
  const title = verify ? 'Підтвердження електронної пошти' : 'Відновлення пароля'
  return `<!doctype html>
<html lang="uk">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head>
<body>
<main>
<h1>${title}</h1>
<p>Введіть пароль від 15 до 128 символів, до 512 байтів у UTF-8.</p>
<form method="post" data-success="${verify ? 'Електронну пошту підтверджено. Тепер можна увійти.' : 'Пароль змінено. Увійдіть із новим паролем.'}">
${verify ? '<p><label>Ім’я <input name="displayName" autocomplete="nickname" required></label></p>' : ''}
<p><label>Новий пароль <input name="password" type="password" autocomplete="new-password" required></label></p>
<button disabled>Зберегти</button>
</form>
<output aria-live="polite"></output>
<p><a id="login" href="/login" hidden>Перейти до входу</a></p>
<noscript>Для продовження увімкніть JavaScript.</noscript>
</main>
<script>${script}</script>
</body>
</html>`
}
