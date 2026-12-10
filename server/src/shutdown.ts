export function registerShutdown(close: () => Promise<void>, timeoutMs = 10_000) {
  let stopping: Promise<void> | undefined

  async function closeWithDeadline() {
    const deadline = setTimeout(() => {
      console.error('Server shutdown timed out.')
      process.exit(1)
    }, timeoutMs)

    try {
      await close()
    } catch {
      console.error('Server shutdown failed.')
      process.exitCode = 1
    } finally {
      clearTimeout(deadline)
    }
  }

  function stop() {
    stopping ??= closeWithDeadline()
    return stopping
  }

  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  return stop
}
