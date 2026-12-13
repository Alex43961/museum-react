import { QRCodeMinimal } from '@liquid-js/qrcode-generator'

export function enrollmentSecret(uri: string) {
  try {
    const url = new URL(uri)
    const secret = url.searchParams.get('secret')
    if (url.protocol === 'otpauth:' && url.hostname === 'totp' && secret && /^[A-Z2-7]{32}$/u.test(secret)) return secret
  } catch {
    // An invalid URI is never displayed or included in diagnostics.
  }
}

export function totpQr(uri: string) {
  if (!enrollmentSecret(uri) || uri.length > 2048) return undefined
  try {
    const code = new QRCodeMinimal(0, 'M')
    code.addData(uri, 'byte')
    code.make()
    const size = code.getModuleCount()
    const segments: string[] = []
    for (let row = 0; row < size; row++) {
      for (let column = 0; column < size; column++) {
        if (code.isDark(row, column)) segments.push(`M${column + 4} ${row + 4}h1v1h-1z`)
      }
    }
    return { size: size + 8, path: segments.join('') }
  } catch {
    return undefined
  }
}
