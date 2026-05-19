import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { AuthProvider } from './contexts/AuthContext';
import ProtectedRoute from './components/ProtectedRoute';
import Layout from './components/Layout';

import LoginView from './views/LoginView';
import ScannerView from './views/ScannerView';
import DashboardView from './views/DashboardView';
import AdminView from './views/AdminView';

export default function App() {
  return (
    <AuthProvider>

      <BrowserRouter>
        <Routes>
          <Route path="/login" element={<LoginView />} />
          
          <Route path="/" element={<Layout />}>
            {/* Index redirects to scanner or dashboard based on role (handled loosely here) */}
            <Route index element={<Navigate to="/scan" replace />} />
            
            <Route path="scan" element={
              <ProtectedRoute allowedRoles={['admin', 'scanner']}>
                <ScannerView />
              </ProtectedRoute>
            } />
            
            <Route path="dashboard" element={
              <ProtectedRoute allowedRoles={['admin', 'scanner']}>
                <DashboardView />
              </ProtectedRoute>
            } />
            
            <Route path="admin" element={
              <ProtectedRoute allowedRoles={['admin']}>
                <AdminView />
              </ProtectedRoute>
            } />
          </Route>
        </Routes>
      </BrowserRouter>
    </AuthProvider>
  );
}
