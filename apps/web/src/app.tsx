import { useMemo } from 'react';
import { createBrowserRouter, Navigate, Outlet, RouterProvider, useLocation } from 'react-router';
import { AccountsPage } from './accounts/accounts-page.tsx';
import { AuditPage } from './admin/audit-page.tsx';
import { CampusesPage } from './admin/campuses-page.tsx';
import { DevicesPage } from './admin/devices-page.tsx';
import { EnrollmentsPage } from './admin/enrollments-page.tsx';
import { ExamRecordingPage } from './admin/exam-recording-page.tsx';
import { RecordingsPage } from './admin/recordings-page.tsx';
import { SitesPage } from './admin/sites-page.tsx';
import { UsersPage } from './admin/users-page.tsx';
import { ApiProvider } from './api/api-context.tsx';
import { createApi } from './api/client.ts';
import { LoginPage } from './auth/login-page.tsx';
import { PasswordPage } from './auth/password-page.tsx';
import { SessionProvider, useSession } from './auth/session.tsx';
import { ClassroomRoute } from './classroom/classroom-route.tsx';
import { LocaleProvider, useT } from './i18n/i18n.tsx';
import { Shell } from './layout/shell.tsx';
import { Notice } from './layout/toolbar.tsx';
import { PoliciesPage } from './policies/policies-page.tsx';
import { PowerPage } from './power/power-page.tsx';
import { RoomsPage } from './rooms/rooms-page.tsx';
import { SoftwarePage } from './software/software-page.tsx';

// Kirmagan foydalanuvchi login'ga, qaytish manzili bilan.
function Protected() {
  const { me, loading } = useSession();
  const location = useLocation();
  const t = useT();
  if (loading) return <Notice>{t('common.loading')}</Notice>;
  if (!me) return <Navigate to={`/login?next=${encodeURIComponent(location.pathname + location.search)}`} replace />;
  if (me.user.mustChangePassword) return <Navigate to="/password" replace />;
  return <Outlet />;
}

function Pages() {
  const { refresh } = useSession();
  const router = useMemo(
    () =>
      createBrowserRouter([
        { path: '/login', element: <LoginPage onSignedIn={refresh} /> },
        { path: '/password', element: <PasswordPage onChanged={refresh} /> },
        {
          element: <Protected />,
          children: [
            {
              element: <Shell />,
              children: [
                { index: true, element: <Navigate to="/rooms" replace /> },
                { path: '/rooms', element: <RoomsPage /> },
                { path: '/rooms/:roomId', element: <ClassroomRoute /> },
                { path: '/power', element: <PowerPage /> },
                { path: '/policies', element: <PoliciesPage /> },
                { path: '/accounts', element: <AccountsPage /> },
                { path: '/software', element: <SoftwarePage /> },
                { path: '/admin/sites', element: <SitesPage /> },
                { path: '/admin/campuses', element: <CampusesPage /> },
                { path: '/admin/users', element: <UsersPage /> },
                { path: '/admin/audit', element: <AuditPage /> },
                { path: '/admin/recordings', element: <RecordingsPage /> },
                { path: '/admin/exam-recording', element: <ExamRecordingPage /> },
                { path: '/admin/devices', element: <DevicesPage /> },
                { path: '/admin/devices/enrollments', element: <EnrollmentsPage /> },
                { path: '*', element: <Navigate to="/rooms" replace /> },
              ],
            },
          ],
        },
      ]),
    [refresh],
  );
  return <RouterProvider router={router} />;
}

export function App() {
  const api = useMemo(
    () =>
      createApi(
        (input, init) => fetch(input, init),
        () => {
          // Sessiya tugadi: login sahifasiga, qaytish manzili bilan (to'liq qayta yuklash holatni tozalaydi).
          if (location.pathname !== '/login') {
            location.assign(`/login?next=${encodeURIComponent(location.pathname + location.search)}`);
          }
        },
        () => {
          if (location.pathname !== '/password') location.assign('/password');
        },
      ),
    [],
  );
  return (
    <LocaleProvider>
      <ApiProvider api={api}>
        <SessionProvider>
          <Pages />
        </SessionProvider>
      </ApiProvider>
    </LocaleProvider>
  );
}
