import { createRootRoute, createRoute, createRouter, Outlet } from '@tanstack/react-router';
import { AppLayout } from './components/AppLayout';
import { LoginPage, SetupPage } from './pages/AuthPages';
import { DashboardPage } from './pages/DashboardPage';
import { DatabasePage } from './pages/DatabasePage';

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

export const router = createRouter({
  routeTree: rootRoute.addChildren([loginRoute, setupRoute, appRoute.addChildren([dashboardRoute, databaseRoute])]),
});

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
