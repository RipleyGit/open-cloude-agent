import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  DOUBAO_REALTIME_CREDENTIAL_TYPE,
  createDoubaoRealtimeSettingsService,
} from '@/modules/voice/realtime/doubao-realtime-settings.service.js';

/** In-memory stand-in for the credentials repository. */
function createStore() {
  let nextId = 1;
  const rows: Array<{ id: number; userId: number; type: string; value: string }> = [];
  return {
    rows,
    list: (userId: number, type: string) => rows.filter((row) => row.userId === userId && row.type === type),
    create: (userId: number, _name: string, type: string, value: string) => {
      rows.push({ id: nextId++, userId, type, value });
    },
    remove: (userId: number, id: number) => {
      const index = rows.findIndex((row) => row.id === id && row.userId === userId);
      if (index >= 0) rows.splice(index, 1);
      return index >= 0;
    },
    getActive: (userId: number, type: string) =>
      rows.filter((row) => row.userId === userId && row.type === type).at(-1)?.value ?? null,
  };
}

const setup = (environmentApiKey = '') => {
  const store = createStore();
  const service = createDoubaoRealtimeSettingsService({ credentials: store, environmentApiKey, defaultVoice: 'voice' });
  return { store, service };
};

test('a saved user key replaces the previous one and wins over the environment key', () => {
  const { store, service } = setup('env-key-1234');
  assert.deepEqual(service.saveApiKey(1, '  first-key-1234 '), { ok: true });
  assert.deepEqual(service.saveApiKey(1, 'second-key-1234'), { ok: true });

  assert.equal(store.list(1, DOUBAO_REALTIME_CREDENTIAL_TYPE).length, 1);
  assert.equal(service.resolveApiKey(1), 'second-key-1234');
  assert.deepEqual(service.getStatus(1), { configured: true, source: 'user', defaultVoice: 'voice' });
});

test('users without a saved key fall back to the environment key', () => {
  const { service } = setup('env-key-1234');
  service.saveApiKey(1, 'user-one-key-1234');

  assert.equal(service.resolveApiKey(2), 'env-key-1234');
  assert.equal(service.resolveApiKey(null), 'env-key-1234');
  assert.equal(service.getStatus(2).source, 'environment');
});

test('clearing the key falls back, and reports unconfigured without any key', () => {
  const { service } = setup();
  service.saveApiKey(1, 'user-key-12345');
  service.clearApiKey(1);
  assert.equal(service.resolveApiKey(1), '');
  assert.deepEqual(service.getStatus(1), { configured: false, source: null, defaultVoice: 'voice' });
});

test('rejects malformed keys without storing them', () => {
  const { store, service } = setup();
  for (const value of ['', 'short', 'has space inside', 42, undefined, 'x'.repeat(513)]) {
    assert.equal(service.saveApiKey(1, value).ok, false);
  }
  assert.equal(store.rows.length, 0);
});

test('status never contains the key', () => {
  const { service } = setup('env-key-1234');
  service.saveApiKey(1, 'user-key-12345');
  const serialized = JSON.stringify([service.getStatus(1), service.getStatus(2)]);
  assert.ok(!serialized.includes('user-key-12345'));
  assert.ok(!serialized.includes('env-key-1234'));
});
