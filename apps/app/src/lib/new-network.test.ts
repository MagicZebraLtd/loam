import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clearSecureStoreFailure,
  cryptoMock,
  failSecureStoreItem,
  resetCryptoMock,
  resetSecureStoreMock,
  secureStoreMock,
} from '@/test-utils/mocks';

const LEGACY_KEY_ITEM = 'loam-db-encryption-persistent-key';

// A tiny file system: existing paths, their text, and paths whose reads or writes fail.
const files = new Map<string, string>();
const failing = new Set<string>();
vi.mock('expo-secure-store', () => secureStoreMock);
vi.mock('expo-crypto', () => cryptoMock);
vi.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///data/files/',
  getInfoAsync: async (uri: string) => {
    if (failing.has(uri)) {
      throw new Error('I/O error');
    }
    return { exists: files.has(uri) };
  },
  makeDirectoryAsync: async () => undefined,
  writeAsStringAsync: async (uri: string, text: string) => {
    if (failing.has(uri)) {
      throw new Error('disk full');
    }
    files.set(uri, text);
  },
  readAsStringAsync: async (uri: string) => {
    if (!files.has(uri)) {
      throw new Error('ENOENT');
    }
    return files.get(uri)!;
  },
}));

const HINT = 'file:///data/files/loam/.loam-db-mode-hint';
type SetupRecord = import('./setup').SetupRecord;

const { clearSetupRecord, detectPreviousNetwork, loadSetupRecord, prepareNewNetwork, saveSetupRecord } = await import('./new-network');
const { getDbEncryptionMode, registerDbEncryption, resolveDbKey, setDbEncryptionMode, setPassphraseCandidate, setPendingNewNetwork } =
  await import('./db-encryption');

async function keyResponse(): Promise<Record<string, unknown>> {
  const posted: unknown[] = [];
  const handlers = new Map<string, (payload: unknown) => void>();
  const cleanup = registerDbEncryption({
    addListener: (name, handler) => handlers.set(name, handler),
    removeAllListeners: (name) => handlers.delete(name),
    post: (_name, payload) => posted.push(payload),
  });
  handlers.get('loam-db-key-request')?.({ requestId: 'r' });
  await new Promise((resolve) => setTimeout(resolve, 0));
  cleanup();
  return posted[0] as Record<string, unknown>;
}

beforeEach(() => {
  files.clear();
  failing.clear();
  setPendingNewNetwork(undefined);
  resetSecureStoreMock();
  resetCryptoMock();
});

describe('detectPreviousNetwork', () => {
  it('offers to continue a kept database, not a dead ephemeral one', async () => {
    expect(await detectPreviousNetwork()).toBe(false);
    files.set('file:///data/files/loam/loam.db', '');
    expect(await detectPreviousNetwork()).toBe(true);
    files.set('file:///data/files/loam/.loam-db-ephemeral', '');
    expect(await detectPreviousNetwork()).toBe(false);
  });
});

describe('detectPreviousNetwork when the folder is hard to read', () => {
  it('never mistakes a kept database for an erased one', async () => {
    files.set('file:///data/files/loam/loam.db', '');
    failing.add('file:///data/files/loam/.loam-db-ephemeral');
    expect(await detectPreviousNetwork()).toBe(true);
    failing.clear();
    failing.add('file:///data/files/loam/loam.db');
    expect(await detectPreviousNetwork()).toBe(true);
  });
});

describe('setup record', () => {
  it('round-trips through secure storage', async () => {
    expect(await loadSetupRecord()).toBeUndefined();
    await saveSetupRecord({ preset: 'private', nodeName: 'Camp', connection: 'wifi' });
    expect(await loadSetupRecord()).toEqual({ preset: 'private', nodeName: 'Camp', connection: 'wifi' });
  });

  it('is forgotten by clearSetupRecord, and a failed delete never throws', async () => {
    await saveSetupRecord({ preset: 'private', nodeName: 'Camp', connection: 'wifi' });
    await clearSetupRecord();
    expect(await loadSetupRecord()).toBeUndefined();
    failSecureStoreItem('loam.setup');
    await expect(clearSetupRecord()).resolves.toBeUndefined();
    clearSecureStoreFailure('loam.setup');
  });
});

describe('prepareNewNetwork', () => {
  it('switches a Community phone to Private with fresh keys and queues the new configuration', async () => {
    await setDbEncryptionMode('persistent');
    const oldKey = (await resolveDbKey('persistent')).key;

    const result = await prepareNewNetwork({ preset: 'private', nodeName: 'Camp', connection: 'hotspot' }, 'es');

    expect(result).toEqual({ ok: true });
    expect(await getDbEncryptionMode()).toBe('ephemeral');
    expect((await resolveDbKey('persistent')).key).not.toBe(oldKey);
    const response = await keyResponse();
    expect(response.mode).toBe('ephemeral');
    expect(response.newNetwork).toMatchObject({
      config: { node: { name: 'Camp', locale: 'es' }, security: { profile: 'hardened' } },
    });
  });

  it('records the chosen mode for the launcher before it starts, and stops if it cannot', async () => {
    await prepareNewNetwork({ preset: 'community', nodeName: 'Camp', connection: 'wifi' }, 'en');
    expect(files.get(HINT)).toBe('persistent');
    const first = (await keyResponse()).newNetwork;

    setPendingNewNetwork(undefined);
    failing.add(HINT);
    const result = await prepareNewNetwork({ preset: 'private', nodeName: 'Camp', connection: 'wifi' }, 'en');
    expect(result).toMatchObject({ ok: false });
    // The failed one is never sent; the first, which already cleared the keys before it, still is.
    expect((await keyResponse()).newNetwork).toEqual(first);
  });

  it('leaves the previous network openable when preparing fails: its key and mode are untouched', async () => {
    await setDbEncryptionMode('persistent');
    const oldKey = (await resolveDbKey('persistent')).key;
    failing.add(HINT);

    const result = await prepareNewNetwork({ preset: 'private', nodeName: 'Camp', connection: 'wifi' }, 'en');

    expect(result).toMatchObject({ ok: false });
    expect(await getDbEncryptionMode()).toBe('persistent');
    expect((await resolveDbKey('persistent')).key).toBe(oldKey);
    expect((await keyResponse()).newNetwork).toBeUndefined();
    // The hint can't be written back either, and the error says the rollback didn't fully land.
    expect(result).toMatchObject({ error: expect.stringContaining("couldn't all be put back") });
  });

  it('puts the previous key back when clearing the keys fails half-way', async () => {
    // CodeRabbit (PR #142): the clear deletes the device secret, then fails on the second item. Restoring
    // only the mode and hint would leave the previous database with no key.
    await setDbEncryptionMode('persistent');
    const oldKey = (await resolveDbKey('persistent')).key;
    const realDelete = secureStoreMock.deleteItemAsync;
    const deleteSpy = vi.spyOn(secureStoreMock, 'deleteItemAsync').mockImplementation(async (key: string) => {
      if (key === LEGACY_KEY_ITEM) {
        throw new Error('Keystore busy');
      }
      return realDelete(key);
    });
    try {
      const result = await prepareNewNetwork({ preset: 'private', nodeName: 'Camp', connection: 'wifi' }, 'en');
      expect(result).toMatchObject({ ok: false });
      expect(result).not.toMatchObject({ error: expect.stringContaining("couldn't all be put back") });
    } finally {
      deleteSpy.mockRestore();
    }
    expect(await getDbEncryptionMode()).toBe('persistent');
    expect(files.get(HINT)).toBe('persistent');
    expect((await resolveDbKey('persistent')).key).toBe(oldKey);
    expect((await keyResponse()).newNetwork).toBeUndefined();
  });

  it('gives a new passphrase network a new key, even with the same passphrase', async () => {
    await setPassphraseCandidate('correct horse');
    await setDbEncryptionMode('passphrase');
    const before = (await resolveDbKey('passphrase')).key;
    await prepareNewNetwork({ preset: 'custom', nodeName: 'Camp', connection: 'wifi' }, 'en');
    expect(await getDbEncryptionMode()).toBe('passphrase');
    await setPassphraseCandidate('correct horse');
    const after = (await resolveDbKey('passphrase')).key;
    expect(before).toBeTruthy();
    expect(after).toBeTruthy();
    expect(after).not.toBe(before);
  });

  it('encrypts a Choose-every-setting network unless the phone already has an encrypted mode', async () => {
    await prepareNewNetwork({ preset: 'custom', nodeName: '', connection: 'wifi' }, 'en');
    expect(await getDbEncryptionMode()).toBe('persistent');
  });

  it('keeps the current storage mode for Choose every setting myself', async () => {
    await setDbEncryptionMode('persistent');
    await prepareNewNetwork({ preset: 'custom', nodeName: '', connection: 'wifi' }, 'en');
    expect(await getDbEncryptionMode()).toBe('persistent');
    expect((await keyResponse()).newNetwork).toMatchObject({ config: { node: { name: 'LOAM', locale: 'en' } } });
  });
});

describe('a new network survives the app being killed before the launcher applies it', () => {
  const PENDING_ITEM = 'loam.newNetwork';
  const DATABASE = 'file:///data/files/loam/loam.db';
  const PRIVATE: SetupRecord = { preset: 'private', nodeName: 'Camp', connection: 'wifi' };

  /** One launch's bridge: answers key requests, and takes the launcher's acknowledgement. */
  function launch() {
    const posted: Record<string, unknown>[] = [];
    const handlers = new Map<string, (payload: unknown) => void>();
    const cleanup = registerDbEncryption({
      addListener: (name, handler) => handlers.set(name, handler),
      removeAllListeners: (name) => handlers.delete(name),
      post: (_name, payload) => posted.push(payload as Record<string, unknown>),
    });
    return {
      cleanup,
      async ask(): Promise<Record<string, unknown>> {
        const before = posted.length;
        handlers.get('loam-db-key-request')?.({ requestId: `r${before}` });
        await vi.waitFor(() => expect(posted.length).toBe(before + 1));
        return posted[before]!;
      },
      applied(id: unknown): void {
        handlers.get('loam-new-network-applied')?.({ id });
      },
    };
  }

  /** What a killed app loses: everything in memory. SecureStore and files stay. */
  function kill(): void {
    setPendingNewNetwork(undefined);
  }

  it('sends nothing on a launch with no stored operation, as before', async () => {
    files.set(DATABASE, '');
    expect(await detectPreviousNetwork()).toBe(true);
    const host = launch();
    expect((await host.ask()).newNetwork).toBeUndefined();
    host.cleanup();
  });

  it('sends the stored operation again under the same id after a kill, and setup offers to continue it', async () => {
    await setDbEncryptionMode('persistent');
    files.set(DATABASE, '');
    await prepareNewNetwork(PRIVATE, 'en');
    const before = launch();
    const sent = (await before.ask()).newNetwork as { id: string };
    before.cleanup();

    kill();
    // An ephemeral marker would make the old network not continuable; the new one still is.
    files.set('file:///data/files/loam/.loam-db-ephemeral', '');
    expect(await detectPreviousNetwork()).toBe(true);
    const after = launch();
    const response = await after.ask();
    expect(response.newNetwork).toEqual(sent);
    expect(response.newNetwork).toMatchObject({ config: { security: { profile: 'hardened' } } });
    expect(response.mode).toBe('ephemeral');
    after.cleanup();
  });

  it('forgets the stored operation once the launcher acknowledges it', async () => {
    await prepareNewNetwork(PRIVATE, 'en');
    const host = launch();
    const sent = (await host.ask()).newNetwork as { id: string };
    host.applied('someone-else');
    expect((await host.ask()).newNetwork).toEqual(sent);
    host.applied(sent.id);
    await vi.waitFor(async () => expect(await secureStoreMock.getItemAsync(PENDING_ITEM)).toBeNull());
    expect((await host.ask()).newNetwork).toBeUndefined();
    host.cleanup();

    kill();
    expect(await detectPreviousNetwork()).toBe(false);
    const next = launch();
    expect((await next.ask()).newNetwork).toBeUndefined();
    next.cleanup();
  });

  it('replaces an unapplied operation with a newer one', async () => {
    await prepareNewNetwork(PRIVATE, 'en');
    kill();
    await prepareNewNetwork({ preset: 'community', nodeName: 'Market', connection: 'wifi' }, 'en');
    const newer = launch();
    const sent = (await newer.ask()).newNetwork as { id: string };
    newer.cleanup();
    expect(sent).toMatchObject({ config: { node: { name: 'Market' } } });

    kill();
    const after = launch();
    expect((await after.ask()).newNetwork).toEqual(sent);
    after.cleanup();
  });

  it('ignores and removes a corrupt stored operation, and the launch goes on as before', async () => {
    const corrupt = '{"id":"0123456789ab","config":';
    await secureStoreMock.setItemAsync(PENDING_ITEM, corrupt);
    const host = launch();
    const response = await host.ask();
    expect(response.newNetwork).toBeUndefined();
    expect(response.mode).toBe('off');
    expect(await secureStoreMock.getItemAsync(PENDING_ITEM)).toBeNull();
    host.cleanup();

    // Setup's opening screen too: only the folder decides, as before.
    await secureStoreMock.setItemAsync(PENDING_ITEM, corrupt);
    expect(await detectPreviousNetwork()).toBe(false);
    expect(await secureStoreMock.getItemAsync(PENDING_ITEM)).toBeNull();
    files.set(DATABASE, '');
    expect(await detectPreviousNetwork()).toBe(true);
  });

  it('stores the operation before clearing any key', async () => {
    await setDbEncryptionMode('persistent');
    await resolveDbKey('persistent');
    const order: string[] = [];
    const realSet = secureStoreMock.setItemAsync;
    const realDelete = secureStoreMock.deleteItemAsync;
    const setSpy = vi.spyOn(secureStoreMock, 'setItemAsync').mockImplementation(async (key: string, value: string) => {
      order.push(`set ${key}`);
      return realSet(key, value);
    });
    const deleteSpy = vi.spyOn(secureStoreMock, 'deleteItemAsync').mockImplementation(async (key: string) => {
      order.push(`delete ${key}`);
      return realDelete(key);
    });
    try {
      expect(await prepareNewNetwork(PRIVATE, 'en')).toEqual({ ok: true });
    } finally {
      setSpy.mockRestore();
      deleteSpy.mockRestore();
    }
    const stored = order.indexOf(`set ${PENDING_ITEM}`);
    const firstKeyCleared = order.findIndex((step) => step.startsWith('delete loam-db-encryption-'));
    expect(stored).toBeGreaterThanOrEqual(0);
    expect(firstKeyCleared).toBeGreaterThan(stored);
  });

  it('stops before anything destructive when the operation cannot be stored', async () => {
    await setDbEncryptionMode('persistent');
    const oldKey = (await resolveDbKey('persistent')).key;
    files.set(HINT, 'persistent');
    const realSet = secureStoreMock.setItemAsync;
    const setSpy = vi.spyOn(secureStoreMock, 'setItemAsync').mockImplementation(async (key: string, value: string) => {
      if (key === PENDING_ITEM) {
        throw new Error('Keystore busy');
      }
      return realSet(key, value);
    });
    let result;
    try {
      result = await prepareNewNetwork(PRIVATE, 'en');
    } finally {
      setSpy.mockRestore();
    }
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining(PENDING_ITEM) });
    expect(result).not.toMatchObject({ error: expect.stringContaining("couldn't all be put back") });
    expect((await resolveDbKey('persistent')).key).toBe(oldKey);
    expect(await getDbEncryptionMode()).toBe('persistent');
    expect(files.get(HINT)).toBe('persistent');
    const host = launch();
    expect((await host.ask()).newNetwork).toBeUndefined();
    host.cleanup();
  });
});
