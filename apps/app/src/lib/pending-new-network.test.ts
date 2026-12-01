import { beforeEach, describe, expect, it, vi } from 'vitest';

import { failSecureStoreItem, resetSecureStoreMock, secureStoreMock } from '@/test-utils/mocks';

vi.mock('expo-secure-store', () => secureStoreMock);

const {
  acknowledgesNewNetwork,
  loadPendingNewNetwork,
  parseNewNetworkOperation,
  PENDING_NEW_NETWORK_ITEM,
  restoredNewNetwork,
  serializeNewNetworkOperation,
  writePendingNewNetworkItem,
} = await import('./pending-new-network');

const operation = { id: '0123456789abcdef01234567', config: { node: { name: 'Camp', locale: 'en' } } };

beforeEach(() => {
  resetSecureStoreMock();
});

describe('parseNewNetworkOperation', () => {
  it('reads back what was stored', () => {
    expect(parseNewNetworkOperation(serializeNewNetworkOperation(operation))).toEqual(operation);
  });

  it('counts anything malformed as none', () => {
    for (const value of [
      null,
      '',
      'not json',
      'null',
      '[]',
      JSON.stringify({ config: operation.config }),
      JSON.stringify({ id: 'short', config: operation.config }),
      JSON.stringify({ id: 'has a space in it', config: operation.config }),
      JSON.stringify({ id: operation.id }),
      JSON.stringify({ id: operation.id, config: [] }),
      JSON.stringify({ id: operation.id, config: 'text' }),
    ]) {
      expect(parseNewNetworkOperation(value), String(value)).toBeUndefined();
    }
  });
});

describe('restoredNewNetwork', () => {
  it('sends nothing when nothing is queued or stored (the launch is unchanged)', () => {
    expect(restoredNewNetwork(undefined, undefined)).toBeUndefined();
  });

  it('sends the stored operation after a kill, and the one queued in this process otherwise', () => {
    const newer = { ...operation, id: 'fedcba9876543210fedcba98' };
    expect(restoredNewNetwork(undefined, operation)).toBe(operation);
    expect(restoredNewNetwork(newer, operation)).toBe(newer);
  });
});

describe('acknowledgesNewNetwork', () => {
  it('matches only the exact operation', () => {
    expect(acknowledgesNewNetwork(operation, { id: operation.id })).toBe(true);
    expect(acknowledgesNewNetwork(operation, { id: 'someone-else' })).toBe(false);
    expect(acknowledgesNewNetwork(operation, {})).toBe(false);
    expect(acknowledgesNewNetwork(operation, undefined)).toBe(false);
    expect(acknowledgesNewNetwork(undefined, { id: operation.id })).toBe(false);
  });
});

describe('loadPendingNewNetwork', () => {
  it('finds nothing when nothing was stored', async () => {
    expect(await loadPendingNewNetwork()).toBeUndefined();
  });

  it('loads a stored operation and leaves it stored', async () => {
    expect(await writePendingNewNetworkItem(serializeNewNetworkOperation(operation))).toBe(true);
    expect(await loadPendingNewNetwork()).toEqual(operation);
    expect(await secureStoreMock.getItemAsync(PENDING_NEW_NETWORK_ITEM)).not.toBeNull();
  });

  it('treats a corrupt record as none and removes it', async () => {
    await secureStoreMock.setItemAsync(PENDING_NEW_NETWORK_ITEM, '{"id":');
    expect(await loadPendingNewNetwork()).toBeUndefined();
    expect(await secureStoreMock.getItemAsync(PENDING_NEW_NETWORK_ITEM)).toBeNull();
  });

  it('treats an unreadable record as none, and never rejects', async () => {
    failSecureStoreItem(PENDING_NEW_NETWORK_ITEM);
    await expect(loadPendingNewNetwork()).resolves.toBeUndefined();
  });
});

describe('writePendingNewNetworkItem', () => {
  it('says when the write did not land', async () => {
    failSecureStoreItem(PENDING_NEW_NETWORK_ITEM);
    expect(await writePendingNewNetworkItem(serializeNewNetworkOperation(operation))).toBe(false);
    expect(await writePendingNewNetworkItem(null)).toBe(false);
  });
});
