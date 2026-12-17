import { Outlet } from 'react-router'
import Header from '../components/layout/header'
import Footer from '../components/layout/footer'

export default function PublicLayout() {
  return (
    <div className="flex min-h-dvh flex-col">
      <Header />
      <main id="museum-content" tabIndex={-1} className="min-w-0 flex-1">
        <Outlet />
      </main>
      <Footer />
    </div>
  )
}
