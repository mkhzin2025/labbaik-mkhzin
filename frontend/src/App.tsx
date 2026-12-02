import { useEffect } from 'react';
import { BrowserRouter as Router, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import LandingPage from './pages/LandingPage';
import LoginPage from './pages/LoginPage';
import RegisterPage from './pages/RegisterPage';
import DashboardLayout from './components/DashboardLayout';
import DashboardHome from './pages/DashboardHome';
import ConversationsPage from './pages/ConversationsPage';
import SettingsPage from './pages/SettingsPage';
import TeamPage from './pages/TeamPage';
import ChannelsPage from './pages/ChannelsPage';
import ReviewsPage from './pages/ReviewsPage';
import CustomersPage from './pages/CustomersPage';
import FlowsPage from './pages/FlowsPage';
import FlowEditorPage from './pages/FlowEditorPage';
import WhatsAppTemplatesPage from './pages/WhatsAppTemplatesPage';
import WhatsAppCampaignPage from './pages/WhatsAppCampaignPage';
import BillingPage from './pages/BillingPage';
import BillingAdminPage from './pages/BillingAdminPage';
import PrivacyPolicyPage from './pages/PrivacyPolicyPage';
import TermsPage from './pages/TermsPage';
import AccountDeletionPage from './pages/AccountDeletionPage';
import AccountDeletionAdminPage from './pages/AccountDeletionAdminPage';
import AnalyticsPage from './pages/AnalyticsPage';
import StoreChatsPage from './pages/StoreChatsPage';
import PlatformConsolePage from './pages/PlatformConsolePage';
import PlatformRequestsPage from './pages/PlatformRequestsPage';
import PlatformLayout from './components/platform/PlatformLayout';
import { isPlatformSession } from './lib/platform-session';
import { ToastProvider } from './components/Toast';
import { ThemeProvider } from './context/ThemeContext';
import './index.css';

// Simple Guard Component. The platform (super admin) session has no tenant dashboard: it goes to the console.
const PrivateRoute = ({ children }: { children: React.ReactNode }) => {
  const isAuthenticated = !!localStorage.getItem('access_token');
  if (!isAuthenticated) return <Navigate to="/login" />;
  if (isPlatformSession()) return <Navigate to="/platform" replace />;
  return <>{children}</>;
};

const PlatformRoute = ({ children }: { children: React.ReactNode }) => {
  if (!localStorage.getItem('access_token') || !isPlatformSession()) return <Navigate to="/login" replace />;
  return <>{children}</>;
};

const SITE_URL = 'https://taelbot.com';
const CANONICAL_ALIASES: Record<string, string> = {
  '/privacy-policy': '/privacy',
  '/terms-of-service': '/terms',
  '/data-deletion': '/account-deletion',
};

// Keeps <link rel="canonical"> in sync with the current route for search engines
const CanonicalLink = () => {
  const { pathname } = useLocation();

  useEffect(() => {
    const path = CANONICAL_ALIASES[pathname] || pathname.replace(/\/+$/, '') || '/';
    let link = document.querySelector<HTMLLinkElement>('link[rel="canonical"]');
    if (!link) {
      link = document.createElement('link');
      link.rel = 'canonical';
      document.head.appendChild(link);
    }
    link.href = `${SITE_URL}${path}`;
  }, [pathname]);

  return null;
};

function App() {
  return (
    <ThemeProvider>
      <ToastProvider>
        <Router>
        <CanonicalLink />
        <Routes>
          {/* Public Routes */}
          <Route path="/login" element={<LoginPage />} />
          <Route path="/register" element={<RegisterPage />} />
          <Route path="/privacy" element={<PrivacyPolicyPage />} />
          <Route path="/privacy-policy" element={<PrivacyPolicyPage />} />
          <Route path="/terms" element={<TermsPage />} />
          <Route path="/terms-of-service" element={<TermsPage />} />
          <Route path="/account-deletion" element={<AccountDeletionPage />} />
          <Route path="/data-deletion" element={<AccountDeletionPage />} />

          {/* Platform console (super admin only) */}
          <Route
            path="/platform/*"
            element={
              <PlatformRoute>
                <PlatformLayout>
                  <Routes>
                    <Route index element={<PlatformConsolePage />} />
                    <Route path="requests" element={<PlatformRequestsPage />} />
                    <Route path="*" element={<Navigate to="/platform" replace />} />
                  </Routes>
                </PlatformLayout>
              </PlatformRoute>
            }
          />

          {/* Protected Dashboard Routes */}
          <Route
            path="/dashboard/*"
            element={
              <PrivateRoute>
                <DashboardLayout>
                  <Routes>
                    <Route index element={<DashboardHome />} />
                    <Route path="conversations" element={<ConversationsPage />} />
                    <Route path="store-chats" element={<StoreChatsPage />} />
                    <Route path="customers" element={<CustomersPage />} />
                    <Route path="flows" element={<FlowsPage />} />
                    <Route path="flows/:id" element={<FlowEditorPage />} />
                    <Route path="channels" element={<ChannelsPage />} />
                    <Route path="whatsapp-templates" element={<WhatsAppTemplatesPage />} />
                    <Route path="whatsapp-campaigns/:id" element={<WhatsAppCampaignPage />} />
                    <Route path="reviews" element={<ReviewsPage />} />
                    <Route path="billing" element={<BillingPage />} />
                    <Route path="billing-admin" element={<BillingAdminPage />} />
                    <Route path="deletion-requests" element={<AccountDeletionAdminPage />} />
                    <Route path="analytics" element={<AnalyticsPage />} />
                    <Route path="settings" element={<SettingsPage />} />
                    <Route path="team" element={<TeamPage />} />
                  </Routes>
                </DashboardLayout>
              </PrivateRoute>
            }
          />


          {/* Public Landing Page */}
          <Route path="/" element={<LandingPage />} />
        </Routes>
      </Router>
    </ToastProvider>
  </ThemeProvider>
  );
}

export default App;


