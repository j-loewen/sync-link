import { createRootRoute, createRoute, createRouter, Outlet } from '@tanstack/react-router';
import { AppLayout } from './components/AppLayout';
import { LoginPage, SetupPage } from './pages/AuthPages';
import { DashboardPage } from './pages/DashboardPage';
import { DatabasePage } from './pages/DatabasePage';
import { DevicesPage } from './pages/DevicesPage';
import { TrackingPage } from './pages/TrackingPage';
import { ConflictsPage } from './pages/ConflictsPage';
import { ProfilePage } from './pages/ProfilePage';
import { ProfilesPage } from './pages/ProfilesPage';
import { UserPage } from './pages/UserPage';
import { SyncLogPage } from './pages/SyncLogPage';
import { UsersPage } from './pages/UsersPage';
import { SYNC_LOG_KINDS, type SyncLogKind } from '@sync-link/protocol';
import type { SyncLogFilter } from './monitoring';

const rootRoute = createRootRoute({ component: Outlet });

const loginRoute = createRoute({ getParentRoute: () => rootRoute, path: '/login', component: LoginPage });
const setupRoute = createRoute({ getParentRoute: () => rootRoute, path: '/setup', component: SetupPage });

/** Everything below needs a signed-in admin (guarded in AppLayout). */
const appRoute = createRoute({ getParentRoute: () => rootRoute, id: 'app', component: AppLayout });
const dashboardRoute = createRoute({ getParentRoute: () => appRoute, path: '/', component: DashboardPage });
const databaseRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/database',
  /** ?table=<name>: the table shown in the schema browser. */
  validateSearch: (search: Record<string, unknown>): { table?: string } => (typeof search.table === 'string' ? { table: search.table } : {}),
  component: function DatabaseRoute() {
    return <DatabasePage table={databaseRoute.useSearch().table} />;
  },
});
const usersRoute = createRoute({ getParentRoute: () => appRoute, path: '/users', component: UsersPage });
const userRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/users/$userId',
  component: function UserRoute() {
    const { userId } = userRoute.useParams();
    return <UserPage key={userId} userId={userId} />;
  },
});
const profilesRoute = createRoute({ getParentRoute: () => appRoute, path: '/profiles', component: ProfilesPage });
const profileRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/profiles/$profileId',
  /** ?table=<name>: the table being edited. */
  validateSearch: (search: Record<string, unknown>): { table?: string } => (typeof search.table === 'string' ? { table: search.table } : {}),
  component: function ProfileRoute() {
    const { profileId } = profileRoute.useParams();
    return <ProfilePage key={profileId} profileId={profileId} table={profileRoute.useSearch().table} />;
  },
});
const trackingRoute = createRoute({ getParentRoute: () => appRoute, path: '/tracking', component: TrackingPage });
const conflictsRoute = createRoute({ getParentRoute: () => appRoute, path: '/conflicts', component: ConflictsPage });
const devicesRoute = createRoute({ getParentRoute: () => appRoute, path: '/devices', component: DevicesPage });
const syncLogRoute = createRoute({
  getParentRoute: () => appRoute,
  path: '/sync-log',
  /** ?deviceId= &kind= &errors=true filter the log. */
  validateSearch: (search: Record<string, unknown>): SyncLogFilter => ({
    ...(typeof search.deviceId === 'string' && { deviceId: search.deviceId }),
    ...(typeof search.kind === 'string' && (SYNC_LOG_KINDS as readonly string[]).includes(search.kind) && { kind: search.kind as SyncLogKind }),
    ...((search.errors === true || search.errors === 'true') && { errors: true }),
  }),
  component: function SyncLogRoute() {
    return <SyncLogPage filter={syncLogRoute.useSearch()} />;
  },
});

export const router = createRouter({
  routeTree: rootRoute.addChildren([loginRoute, setupRoute, appRoute.addChildren([dashboardRoute, databaseRoute, trackingRoute, usersRoute, userRoute, profilesRoute, profileRoute, devicesRoute, syncLogRoute, conflictsRoute])]),
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
