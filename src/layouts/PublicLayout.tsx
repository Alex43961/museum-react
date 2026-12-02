import { Outlet } from 'react-router'
import Header from '../components/layout/header'
import Footer from '../components/layout/footer'

export default function PublicLayout() {
  return (
    <div className="flex min-h-dvh flex-col">
      <Header />
      <main className="flex-1 bg-[#fbf5e9] text-stone-900">
        <Outlet />
      </main>
      <Footer />
    </div>
  )
}