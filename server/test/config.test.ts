import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readDatabaseUrl, readServerConfig } from '../src/config.js'

test('server defaults to loopback and uses the dedicated development database', () => {
  const config = readServerConfig({ MUSEUM_DEV_DB_PASSWORD: 'placeholder:@/%' })
  const url = new URL(config.databaseUrl)
  assert.equal(config.host, '127.0.0.1')
  assert.equal(config.port, 3001)
  assert.equal(url.host, '127.0.0.1:55432')
  assert.equal(url.pathname, '/museum_react_dev')
  assert.equal(decodeURIComponent(url.password), 'placeholder:@/%')
})

test('an explicit PostgreSQL URL takes precedence and an invalid one never falls back', () => {
  const databaseUrl = 'postgresql://example:placeholder@localhost:1234/example'
  assert.equal(readDatabaseUrl({ DATABASE_URL: databaseUrl }), databaseUrl)

  for (const invalidUrl of [
    '',
    'https://example:placeholder@localhost/example',
    'postgres://example@localhost/example',
    'postgres://example:placeholder@localhost/',
    'postgres://example:placeholder@localhost:0/example',
    'postgres://example:placeholder@localhost:99999/example',
    'postgres://example:%GG@localhost/example',
  ]) {
    assert.throws(
      () => readDatabaseUrl({ DATABASE_URL: invalidUrl, MUSEUM_DEV_DB_PASSWORD: 'placeholder' }),
      { message: /^DATABASE_URL must be a valid PostgreSQL URL/ },
    )
  }
  assert.throws(() => readDatabaseUrl({}), { message: 'MUSEUM_DEV_DB_PASSWORD is required' })
})

test('invalid HTTP bind settings are rejected', () => {
  for (const port of ['0', '65536', '1.5', ' 3001', '3001\n', '']) {
    assert.throws(() => readServerConfig({ SERVER_PORT: port }), { message: /^SERVER_PORT / })
  }
  for (const host of [
    'http://localhost', 'localhost:3001', '127.1', '999.1.1.1', '127.0.0.1.', 'a..b',
    'a-.b', '-a.b', 'localhost\n', '::gg', '[::1]', 'x'.repeat(64),
  ]) {
    assert.throws(() => readServerConfig({ SERVER_HOST: host }), { message: /^SERVER_HOST / })
  }
})

test('HTTP bind accepts hostnames and IP literals', () => {
  for (const host of ['localhost', 'museum.example.', '0.0.0.0', '127.0.0.1', '::1', '::']) {
    assert.equal(readServerConfig({ SERVER_HOST: host, MUSEUM_DEV_DB_PASSWORD: 'placeholder' }).host, host)
  }
})
