import { Alert, Card, Loader, Stack, Text, Title } from '@mantine/core';
import { useTranslation } from 'react-i18next';
import { errorMessage } from '../api';
import { DevicesTable } from '../components/DevicesTable';
import { useDevices } from '../users';

export function DevicesPage() {
  const { t } = useTranslation();
  const devices = useDevices();
  return (
    <Stack>
      <Title order={2}>{t('nav.devices')}</Title>
      <Text size="sm" c="dimmed" maw={720}>
        {t('devices.intro')}
      </Text>
      <Card withBorder>
        {devices.isPending ? <Loader /> : devices.isError ? <Alert color="red">{errorMessage(devices.error)}</Alert> : <DevicesTable devices={devices.data} showUser />}
      </Card>
    </Stack>
  );
}
