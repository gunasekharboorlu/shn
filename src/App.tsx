/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { ProtectedRoute } from './layouts/ProtectedRoute';
import { AuthCallbackPage } from './pages/AuthCallbackPage';
import { LoginPage } from './pages/LoginPage';
import { RegisterPage } from './pages/RegisterPage';
import { WorkspaceFormPage } from './pages/WorkspaceFormPage';
import { ContinuumProvider } from './stores/ContinuumContext';

export default function App() {
  return (
    <ContinuumProvider>
      <BrowserRouter>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/register" element={<RegisterPage />} />
          <Route path="/auth/callback" element={<AuthCallbackPage />} />
          <Route path="/auth/callback/" element={<AuthCallbackPage />} />

          <Route
            path="/workspace"
            element={
              <ProtectedRoute>
                <WorkspaceFormPage />
              </ProtectedRoute>
            }
          />

          {/* Redirect root and any legacy routes cleanly to the single workspace page */}
          <Route path="/" element={<Navigate to="/workspace" replace />} />
          <Route path="*" element={<Navigate to="/workspace" replace />} />
        </Routes>
      </BrowserRouter>
    </ContinuumProvider>
  );
}
