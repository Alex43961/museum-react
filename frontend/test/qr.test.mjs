import assert from 'node:assert/strict'
import { test } from 'node:test'
import { QRCodeMinimal } from '@liquid-js/qrcode-generator'
import { enrollmentSecret, totpQr } from '../../src/auth/qr.ts'

const uri = 'otpauth://totp/Museum:fixture%40example.test?secret=JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP&issuer=Museum&digits=6&period=30'

test('TOTP QR matrix represents the complete URI with a four-module quiet zone', () => {
  const image = totpQr(uri)
  const reference = new QRCodeMinimal(0, 'M')
  reference.addData(uri, 'byte')
  reference.make()
  assert.equal(image.size, reference.getModuleCount() + 8)
  const black = new Set(image.path.match(/M\d+ \d+h1v1h-1z/g))
  for (let row = 0; row < image.size; row++) {
    for (let col = 0; col < image.size; col++) {
      const inside = row >= 4 && row < image.size - 4 && col >= 4 && col < image.size - 4
      assert.equal(black.has(`M${col} ${row}h1v1h-1z`), inside && reference.isDark(row - 4, col - 4))
    }
  }
  assert.notDeepEqual(totpQr(uri.replace('Museum:', 'Archive:')), image)
  assert.equal(enrollmentSecret(uri), 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP')
})

test('invalid or oversized enrollment data falls back without exposing values', () => {
  assert.equal(totpQr('https://example.test/'), undefined)
  assert.equal(totpQr(`${uri}&fixture=${'x'.repeat(2048)}`), undefined)
  assert.equal(enrollmentSecret('invalid'), undefined)
})
