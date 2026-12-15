import { Group, Text } from '@mantine/core';

/** The app icon (public/favicon.svg) and name. */
export function Logo({ size = 28 }: { size?: number }) {
  return (
    <Group gap={8} wrap="nowrap">
      <img src="/favicon.svg" width={size} height={size} alt="" />
      <Text fw={700} size="lg">
        sync-link
      </Text>
    </Group>
  );
}
