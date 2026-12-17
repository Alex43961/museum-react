import { BrowserRouter, Route, Routes } from 'react-router'
import { lazy, Suspense } from 'react'
import AccountPage from './auth/AccountPage'
import { LoginPage, MailPage } from './auth/EntryPages'
import MfaPage from './auth/MfaPage'
import { Protected, SessionLoading, SessionMonitor } from './auth/routes'
import PublicLayout from './layouts/PublicLayout'
import HomePage from './pages/HomePage'
import SectionPage from './pages/SectionPage'
import ArticlesPage from './pages/ArticlesPage'
import ArticlePage from './pages/ArticlePage'
import { pages } from './data/site'
const AdminArticlesPage = lazy(() => import('./pages/AdminArticlesPage'))
const AdminPage = lazy(() => import('./auth/AdminPage'))

export default function App() {
  return (
    <BrowserRouter>
      <SessionMonitor />
      <Routes>
        <Route element={<Protected role="editor" />}>
          <Route path="/admin/articles" element={<Suspense fallback={<SessionLoading />}><AdminArticlesPage /></Suspense>} />
        </Route>
        <Route element={<PublicLayout />}>
          <Route index element={<HomePage />} />
          {Object.values(pages).map(({ href, ...page }) => (
            <Route key={href} path={href} element={<SectionPage {...page} />} />
          ))}
          <Route path="articles" element={<ArticlesPage />} />
          <Route path="articles/:slug" element={<ArticlePage />} />
          <Route path="login" element={<LoginPage />} />
          <Route path="register" element={<MailPage />} />
          <Route path="password/forgot" element={<MailPage reset />} />
          <Route path="mfa" element={<MfaPage />} />
          <Route path="account/mfa" element={<MfaPage manage />} />
          <Route element={<Protected />}>
            <Route path="account" element={<AccountPage />} />
          </Route>
          <Route element={<Protected role="admin" />}>
            <Route path="admin/users" element={<Suspense fallback={<SessionLoading />}><AdminPage /></Suspense>} />
            <Route path="admin/users/:id" element={<Suspense fallback={<SessionLoading />}><AdminPage /></Suspense>} />
          </Route>
          <Route path="*" element={<SectionPage label="Сторінку не знайдено" />} />
        </Route>
      </Routes>
    </BrowserRouter>
  )
}
