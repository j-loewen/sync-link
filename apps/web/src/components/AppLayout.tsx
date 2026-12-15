import { AppShell, Badge, Burger, Center, Group, Loader, Menu, NavLink, UnstyledButton, Text } from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { IconActivity, IconArrowsDiff, IconChevronDown, IconDatabase, IconDeviceMobile, IconKey, IconLayoutDashboard, IconListDetails, IconLogout, IconUserShield, IconTableOptions, IconUsers } from '@tabler/icons-react';
import { Link, Navigate, Outlet, useNavigate, useRouterState } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { useLogout, useMe } from '../auth';
import { useOpenConflictCount } from '../conflicts';
import { ChangePasswordModal } from './ChangePasswordModal';
import { Logo } from './Logo';
import { ThemeToggle } from './ThemeToggle';

/** Sections of the admin UI; each milestone adds its own (database, users, devices, profiles, ...). */
const NAV = [
  { to: '/', labelKey: 'nav.dashboard', icon: IconLayoutDashboard },
  { to: '/database', labelKey: 'nav.database', icon: IconDatabase },
  { to: '/tracking', labelKey: 'nav.tracking', icon: IconActivity },
  { to: '/users', labelKey: 'nav.users', icon: IconUsers },
  { to: '/profiles', labelKey: 'nav.profiles', icon: IconTableOptions },
  { to: '/devices', labelKey: 'nav.devices', icon: IconDeviceMobile },
  { to: '/sync-log', labelKey: 'nav.syncLog', icon: IconListDetails },
  { to: '/conflicts', labelKey: 'nav.conflicts', icon: IconArrowsDiff },
] as const;

/** Frame of every page that needs a signed-in admin; sends everyone else to sign in. */
export function AppLayout() {
  const { t } = useTranslation();
  const me = useMe();
  const logout = useLogout();
  const navigate = useNavigate();
  const pathname = useRouterState({ select: (s) => s.location.pathname });
  const [navOpen, nav] = useDisclosure(false);
  const [passwordOpen, password] = useDisclosure(false);
  const openConflicts = useOpenConflictCount().data?.open ?? 0;

  if (me.isPending) {
    return (
      <Center mih="100dvh">
        <Loader />
      </Center>
    );
  }
  if (!me.data) return <Navigate to="/login" />;

  const signOut = () => logout.mutate(undefined, { onSettled: () => void navigate({ to: '/login' }) });

  return (
    <AppShell header={{ height: 56 }} navbar={{ width: 240, breakpoint: 'sm', collapsed: { mobile: !navOpen } }} padding="md">
      <AppShell.Header>
        <Group h="100%" px="md" justify="space-between">
          <Group gap="sm">
            <Burger opened={navOpen} onClick={nav.toggle} hiddenFrom="sm" size="sm" aria-label={t('layout.menu')} />
            <Logo />
          </Group>
          <Group gap="xs">
            <ThemeToggle />
            <Menu position="bottom-end" width={200}>
              <Menu.Target>
                <UnstyledButton px="xs" py={4} aria-label={t('layout.account')}>
                  <Group gap={6} wrap="nowrap">
                    <IconUserShield size={18} />
                    <Text size="sm" fw={500}>
                      {me.data.username}
                    </Text>
                    <IconChevronDown size={14} />
                  </Group>
                </UnstyledButton>
              </Menu.Target>
              <Menu.Dropdown>
                <Menu.Item leftSection={<IconKey size={16} />} onClick={password.open}>
                  {t('account.changePassword')}
                </Menu.Item>
                <Menu.Item leftSection={<IconLogout size={16} />} onClick={signOut}>
                  {t('auth.signOut')}
                </Menu.Item>
              </Menu.Dropdown>
            </Menu>
          </Group>
        </Group>
      </AppShell.Header>
      <AppShell.Navbar p="xs">
        {NAV.map((item) => (
          <NavLink
            key={item.to}
            component={Link}
            to={item.to}
            label={t(item.labelKey)}
            leftSection={<item.icon size={18} />}
            rightSection={
              item.to === '/conflicts' && openConflicts > 0 ? (
                <Badge size="sm" color="orange" variant="filled" circle={openConflicts < 10}>
                  {openConflicts}
                </Badge>
              ) : undefined
            }
            active={item.to === '/' ? pathname === '/' : pathname === item.to || pathname.startsWith(`${item.to}/`)}
            onClick={nav.close}
          />
        ))}
      </AppShell.Navbar>
      <AppShell.Main>
        <Outlet />
      </AppShell.Main>
      <ChangePasswordModal opened={passwordOpen} onClose={password.close} />
    </AppShell>
  );
}
