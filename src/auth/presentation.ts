export const roles = { user: 'Користувач', editor: 'Редактор', admin: 'Адміністратор' }
export const formatDate = (value: string) => new Date(value).toLocaleString('uk-UA')

export function formText(form: HTMLFormElement, name: string) {
  return String(new FormData(form).get(name) ?? '')
}
