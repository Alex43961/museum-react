import { readFileSync } from 'node:fs'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import tailwindcss from '@tailwindcss/vite'

// https://vite.dev/config/
export default defineConfig(({ command }) => {
  const certPath = process.env.MUSEUM_HTTPS_CERT
  const keyPath = process.env.MUSEUM_HTTPS_KEY
  const httpsRequested = command === 'serve' && Boolean(certPath || keyPath)
  if (httpsRequested && (!certPath || !keyPath)) throw new Error('Set both MUSEUM_HTTPS_CERT and MUSEUM_HTTPS_KEY.')
  const port = Number(process.env.MUSEUM_API_PORT ?? '3001')
  if (httpsRequested && (!Number.isInteger(port) || port < 1 || port > 65535)) throw new Error('Invalid MUSEUM_API_PORT.')
  return {
    devtools: false,
    plugins: [react(), tailwindcss()],
    ...(httpsRequested && certPath && keyPath && {
      server: {
        host: 'localhost',
        port: 3443,
        strictPort: true,
        https: { cert: readFileSync(certPath), key: readFileSync(keyPath) },
        proxy: { '^/api/v1(?:/|\\?|$)': { target: `http://127.0.0.1:${port}`, changeOrigin: false } },
      },
    }),
  }
})
