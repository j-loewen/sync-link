import type { TFunction } from 'i18next';
import type { TrackingTableDto } from '@sync-link/protocol';

export type TrackingTableState = TrackingTableDto['state'];

export const TRACKING_STATE_COLOR: Record<TrackingTableState, string> = { ok: 'teal', not_tracked: 'gray', triggers_missing: 'red', key_changed: 'red', table_missing: 'red' };

export function trackingStateText(t: TFunction, state: TrackingTableState): string {
  switch (state) {
    case 'ok':
      return t('tracking.state.ok');
    case 'not_tracked':
      return t('tracking.state.notTracked');
    case 'triggers_missing':
      return t('tracking.state.triggersMissing');
    case 'key_changed':
      return t('tracking.state.keyChanged');
    case 'table_missing':
      return t('tracking.state.tableMissing');
  }
}

/** What a broken state means and what to do; null when there is nothing to explain. */
export function trackingStateHint(t: TFunction, state: TrackingTableState): string | null {
  switch (state) {
    case 'triggers_missing':
      return t('tracking.hint.triggersMissing');
    case 'key_changed':
      return t('tracking.hint.keyChanged');
    case 'table_missing':
      return t('tracking.hint.tableMissing');
    default:
      return null;
  }
}
