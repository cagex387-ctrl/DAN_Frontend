import { lazy, Suspense, useEffect } from 'react';
import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { applyTheme, getTheme } from './lib/theme';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import { ConflictsProvider } from './contexts/ConflictsContext';
import DialogProvider from './components/DialogProvider';
import ToastProvider from './components/ToastProvider';
import EventsProvider from './contexts/EventsProvider';
import ClubsProvider from './contexts/ClubsProvider';
import { OfflineBanner, UpdateBar } from './components/StatusBars';
import ProtectedRoute from './components/ProtectedRoute';
import Layout from './components/Layout';
import LoginView from './views/LoginView';
import { homePath } from './lib/roles';
import AccountView from './views/AccountView';

// Route-level code splitting: the camera library and admin tools only load when needed.
const ScannerView = lazy(() => import('./views/ScannerView'));
const DashboardView = lazy(() => import('./views/DashboardView'));
const HistoryView = lazy(() => import('./views/HistoryView'));
const AdminView = lazy(() => import('./views/AdminView'));
const TvView = lazy(() => import('./views/TvView'));
const SendView = lazy(() => import('./views/SendView'));
const ClubView = lazy(() => import('./views/ClubView'));
const ClubManageView = lazy(() => import('./views/ClubManageView'));
const AuctionScreenView = lazy(() => import('./views/AuctionScreenView'));
const BidView = lazy(() => import('./views/BidView'));

// Club pages wear the club palette, everything else the Day & Night cyan - re-applied on every
// navigation, since the app moves between the two worlds without a page load.
function PaletteFollowsRoute() {
  const { pathname } = useLocation();
  useEffect(() => { applyTheme(getTheme()); }, [pathname]);
  return null;
}

function Home() {
  const { user } = useAuth();
  return <Navigate to={user ? homePath(user) : '/login'} replace />;
}

export default function App() {
  return (
    <AuthProvider>
      <ToastProvider>
      <DialogProvider>
      <ConflictsProvider>
      <BrowserRouter>
        <PaletteFollowsRoute />
        <EventsProvider>
        <ClubsProvider>
        <UpdateBar />
        <OfflineBanner />
        <Suspense fallback={<div className="page-loading">Loading…</div>}>
          <Routes>
            <Route path="/login" element={<LoginView />} />
            <Route path="/tv/:eventId" element={<ProtectedRoute allowedRoles={['admin']}><TvView /></ProtectedRoute>} />
            {/* The auction's big screen: outside <Layout> for the same reason /tv is - every pixel
                of chrome is a pixel not spent on the figure the room is trying to read. Staff open
                it on the venue's own screen, so it stays behind a club login. */}
            <Route path="/club/:clubId/auction/:auctionId/screen" element={<ProtectedRoute club><AuctionScreenView /></ProtectedRoute>} />
            {/* The guest's bidding page. The ONLY route in the app with no login at all: it is
                reached by scanning the QR on a table, and the card scanned there is what identifies
                the bidder. It holds its own token (lib/bid.js) so it cannot disturb a staff
                session on the same phone. */}
            <Route path="/bid/:tableToken" element={<BidView />} />
            <Route path="/" element={<Layout />}>
              <Route index element={<Home />} />
              <Route path="scan" element={<ProtectedRoute allowedRoles={['admin', 'scanner']}><ScannerView /></ProtectedRoute>} />
              <Route path="dashboard" element={<ProtectedRoute allowedRoles={['admin', 'scanner']}><DashboardView /></ProtectedRoute>} />
              <Route path="history" element={<ProtectedRoute allowedRoles={['admin', 'scanner']}><HistoryView /></ProtectedRoute>} />
              <Route path="account" element={<ProtectedRoute><AccountView /></ProtectedRoute>} />
              <Route path="send" element={<ProtectedRoute allowedRoles={['distributor']}><SendView /></ProtectedRoute>} />
              <Route path="club" element={<ProtectedRoute club><ClubView /></ProtectedRoute>} />
              <Route path="club/manage" element={<ProtectedRoute clubAdmin><ClubManageView /></ProtectedRoute>} />
              <Route path="club/manage/:tab" element={<ProtectedRoute clubAdmin><ClubManageView /></ProtectedRoute>} />
              <Route path="admin" element={<ProtectedRoute allowedRoles={['admin']}><AdminView /></ProtectedRoute>} />
              <Route path="admin/:tab" element={<ProtectedRoute allowedRoles={['admin']}><AdminView /></ProtectedRoute>} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Route>
          </Routes>
        </Suspense>
        </ClubsProvider>
        </EventsProvider>
      </BrowserRouter>
      </ConflictsProvider>
      </DialogProvider>
      </ToastProvider>
    </AuthProvider>
  );
}
