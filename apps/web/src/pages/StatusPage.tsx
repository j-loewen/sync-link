import { Badge, Card, Container, Group, Stack, Text, Title } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import type { AdminHealth } from '@sync-link/protocol';
import { api } from '../api';

export function StatusPage() {
  const { t } = useTranslation();
  const health = useQuery({ queryKey: ['health'], queryFn: () => api<AdminHealth>('/health'), refetchInterval: 10_000 });
  return (
    <Container size="sm" py="xl">
      <Stack>
        <Title order={2}>{t('app.name')}</Title>
        <Card withBorder>
          <Stack gap="sm">
            <Title order={4}>{t('status.title')}</Title>
            <Group justify="space-between">
              <Text>{t('status.adminApi')}</Text>
              <Badge color={health.isSuccess ? 'teal' : 'red'}>{health.isSuccess ? t('status.online') : t('status.offline')}</Badge>
            </Group>
          </Stack>
        </Card>
        <Text c="dimmed" size="sm">
          {t('status.next')}
        </Text>
      </Stack>
    </Container>
  );
}
