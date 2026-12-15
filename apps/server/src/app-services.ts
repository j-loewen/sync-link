import type { LiveHub } from './live/hub';
import type { Maintenance } from './services/maintenance';
import type { UserSource } from './services/user-source';

/** Long-lived parts shared by both listeners (created in index.ts, or test/helpers.ts). */
export interface AppServices {
  /** Live notifications to connected devices. */
  live: LiveHub;
  /** The external user source and its refresh timer. */
  userSource: UserSource;
  /** Hourly pruning of the sync log and of recorded deletes. */
  maintenance: Maintenance;
}
