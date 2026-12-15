import type { ColumnMode, ProfileColumn, ProfileTable, SyncDirection } from '@sync-link/protocol';

/** The direction a column's changes actually flow: its mode applied to its table's direction. */
export function effectiveDirection(table: Pick<ProfileTable, 'direction'>, column: Pick<ProfileColumn, 'mode'>): SyncDirection {
  switch (column.mode) {
    case 'inherit':
      return table.direction;
    case 'readOnly':
      return 'serverToClient';
    case 'clientOwned':
      return 'clientToServer';
    case 'twoWay':
      return 'twoWay';
  }
}

export const sendsToClient = (d: SyncDirection) => d !== 'clientToServer';
export const acceptsFromClient = (d: SyncDirection) => d !== 'serverToClient';

/** Column modes a table of this direction allows: a column may narrow its table's direction, never widen it. */
export function allowedModes(direction: SyncDirection): ColumnMode[] {
  switch (direction) {
    case 'serverToClient':
      return ['inherit', 'readOnly'];
    case 'clientToServer':
      return ['inherit', 'clientOwned'];
    case 'twoWay':
      return ['inherit', 'readOnly', 'clientOwned', 'twoWay'];
  }
}
