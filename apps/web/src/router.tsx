import { createRootRoute, createRoute, createRouter, Outlet } from '@tanstack/react-router';
import { StatusPage } from './pages/StatusPage';

const rootRoute = createRootRoute({ component: Outlet });

const statusRoute = createRoute({ getParentRoute: () => rootRoute, path: '/', component: StatusPage });

export const router = createRouter({ routeTree: rootRoute.addChildren([statusRoute]) });

declare module '@tanstack/react-router' {
  interface Register {
    router: typeof router;
  }
}
