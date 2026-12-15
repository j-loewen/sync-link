import { Badge, Card, Group, List, Stack, Text, Title } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { AdminHealth } from '@sync-link/protocol';
import { api } from '../api';

export function DashboardPage() {
  const { t } = useTranslation();
  const health = useQuery({ queryKey: ['health'], queryFn: () => api<AdminHealth>('/health'), refetchInterval: 10_000 });
  return (
    <Stack maw={720}>
      <Title order={2}>{t('nav.dashboard')}</Title>
      <Card withBorder>
        <Stack gap="sm">
          <Title order={4}>{t('dashboard.status')}</Title>
          <Group justify="space-between">
            <Text>{t('dashboard.server')}</Text>
            <Badge color={health.isSuccess ? 'teal' : 'red'}>{health.isSuccess ? t('dashboard.online') : t('dashboard.offline')}</Badge>
          </Group>
        </Stack>
      </Card>
      <Card withBorder>
        <Stack gap="sm">
          <Title order={4}>{t('dashboard.nextSteps')}</Title>
          <List size="sm" spacing={4}>
            <List.Item>{t('dashboard.stepDatabase')}</List.Item>
            <List.Item>{t('dashboard.stepUsers')}</List.Item>
            <List.Item>{t('dashboard.stepProfiles')}</List.Item>
          </List>
        </Stack>
      </Card>
    </Stack>
  );
}
