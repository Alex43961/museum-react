import { BrowserRouter, Route, Routes } from 'react-router'
import PublicLayout from './layouts/PublicLayout'
import HomePage from './pages/HomePage'
import SectionPage from './pages/SectionPage'
import ArticlesPage from './pages/ArticlesPage'
import ArticlePage from './pages/ArticlePage'
import AdminArticlesPage from './pages/AdminArticlesPage'

export default function App() {
  return (
    <BrowserRouter>
      <Routes>
        <Route path="/admin/articles" element={<AdminArticlesPage />} />
        <Route element={<PublicLayout />}>
          <Route index element={<HomePage />} />
          <Route path="collection" element={<SectionPage title="Колекція" />} />
          <Route path="events" element={<SectionPage title="Заходи" />} />
          <Route path="articles" element={<ArticlesPage />} />
          <Route path="articles/:slug" element={<ArticlePage />} />
          <Route path="visit" element={<SectionPage title="Відвідування" />} />
          <Route path="contacts" element={<SectionPage title="Контакти" />} />
          <Route path="*" element={<SectionPage title="Сторінку не знайдено" />} />
        </Route>
      </Routes>
    </BrowserRouter>
  )
}