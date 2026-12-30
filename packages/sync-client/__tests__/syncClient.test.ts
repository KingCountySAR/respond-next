import { describe, expect, it } from 'vitest';
import { SyncClient, type Transport } from '@sync/client';
import { RECONNECT_ASKED } from '@sync/core';
import { testRegistry } from '../../sync-core/__tests__/testDomain';

function countingClient() {
  const opened: Transport[] = [];
  const closed: (number | undefined)[] = [];
  const client = new SyncClient({
    registry: testRegistry,
    viewer: { userId: 'u1', tier: 'manage' },
    transport: () => {
      const t: Transport = { open() {}, send() {}, close: (code) => void closed.push(code) };
      opened.push(t);
      return t;
    },
  });
  return { client, opened, closed };
}

describe('reconnect', () => {
  it('gives up on a connection stuck connecting, and starts another', async () => {
    const { client, opened, closed } = countingClient();
    await client.start();
    client.kick(); // leaves an attempt under way alone
    expect(opened).toHaveLength(1);
    client.reconnect();
    expect(opened).toHaveLength(2);
    expect(client.status.state).toBe('connecting');
    expect(closed).toEqual([RECONNECT_ASKED]);
    client.stop();
    client.reconnect();
    expect(opened).toHaveLength(2);
  });
});

describe('start and stop', () => {
  it('stays stopped when stop() lands while start() is still loading', async () => {
    const { client, opened } = countingClient();
    const starting = client.start();
    client.stop();
    await starting;
    expect(opened).toHaveLength(0);
  });

  it('connects once through a StrictMode-style start, stop, start', async () => {
    const { client, opened } = countingClient();
    const first = client.start();
    client.stop();
    const second = client.start();
    await Promise.all([first, second]);
    expect(opened).toHaveLength(1);
    client.stop();
  });
});
