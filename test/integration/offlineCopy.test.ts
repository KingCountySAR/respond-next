import { afterEach, describe, expect, it } from 'vitest';
import { MemoryPersistence, SyncClient } from '@sync/client';
import { Hub, MemoryStorage } from '@sync/server';
import { activityProjector, activityRegistry } from '@sync/domain';
import { MANAGER, activityArgs } from '../../packages/domain/__tests__/helpers';
import { SimNetwork, mulberry32 } from './sim';

async function until(check: () => boolean) {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(check()).toBe(true);
}

const clients: { stop(): void }[] = [];
afterEach(() => clients.splice(0).forEach((c) => c.stop()));

function setup() {
  const hub = new Hub({ storage: new MemoryStorage(), registry: activityRegistry, projector: activityProjector, now: Date.now });
  const net = new SimNetwork(hub, mulberry32(5));
  net.latencyMs = 10;
  const persistence = new MemoryPersistence();
  const client = (p = persistence) => {
    const c = new SyncClient({ registry: activityRegistry, viewer: MANAGER, transport: net.transportFor(0, MANAGER), persistence: p });
    clients.push(c);
    return c;
  };
  return { net, persistence, client };
}

describe('the offline copy', () => {
  it('says when it was last up to date, across a restart', async () => {
    const s = setup();
    const first = s.client();
    await first.start();
    await first.open('a1');
    first.mutate('a1', 'createActivity', activityArgs());
    await until(() => first.status.state === 'live' && first.status.pending === 0 && first.status.rtt !== undefined);
    expect(first.status.syncedAt).toBeUndefined(); // connected: it's current

    const before = Date.now();
    s.net.cut(0);
    await until(() => first.status.state !== 'live');
    const syncedAt = first.status.syncedAt!;
    expect(syncedAt).toBeLessThanOrEqual(before);
    expect(before - syncedAt).toBeLessThan(5_000);
    first.stop();

    // The phone restarts out of coverage: the copy still knows how old it is.
    const second = s.client();
    await second.start();
    await second.open('a1');
    expect(second.status.state).not.toBe('live');
    expect(second.status.syncedAt).toBe(syncedAt);
    expect(second.snapshot('a1').version).toBe(1);
  });

  it('has never been up to date until it has heard from the server', async () => {
    const s = setup();
    s.net.cut(0);
    const c = s.client();
    await c.start();
    expect(c.status.syncedAt).toBeUndefined();
  });

  it('saves at once when asked, not after the usual short delay', async () => {
    const s = setup();
    s.net.cut(0);
    const c = s.client();
    await c.start();
    await c.open('a1');
    c.mutate('a1', 'createActivity', activityArgs());
    c.saveNow();
    await Promise.resolve();
    expect((await s.persistence.loadActivity('a1'))?.pending).toHaveLength(1);
  });

  it('saves when it was last up to date while still connected, for a page killed while hidden', async () => {
    const s = setup();
    const c = s.client();
    await c.start();
    await until(() => c.status.rtt !== undefined);
    c.saveNow();
    await Promise.resolve();
    const saved = (await s.persistence.loadMeta())?.syncedAt;
    expect(saved).toBeGreaterThan(Date.now() - 5_000);
  });
});

describe('a full sync', () => {
  /** A copy with something missing, though it says it's at the latest version. */
  async function damaged() {
    const s = setup();
    const first = s.client();
    await first.start();
    await first.open('a1');
    first.mutate('a1', 'createActivity', activityArgs({ title: 'Lost hiker' }));
    await until(() => first.status.state === 'live' && first.status.pending === 0);
    first.stop();
    const saved = (await s.persistence.loadActivity('a1'))!;
    await s.persistence.saveActivity('a1', { ...saved, confirmed: [] });
    const c = s.client();
    await c.start();
    await c.open('a1');
    await until(() => c.status.state === 'live' && c.status.rtt !== undefined);
    const count = () => [...c.snapshot('a1').all()].length;
    expect(count()).toBe(0); // catching up doesn't mend it
    return { ...s, c, count, whole: saved.confirmed.length };
  }

  it('replaces the copy with the server’s', async () => {
    const { c, count, whole } = await damaged();
    c.resync();
    expect(c.status.resyncing).toBe(true);
    await until(() => !c.status.resyncing);
    expect(count()).toBe(whole);
  });

  it('happens on the next connection when this one drops first, and keeps changes not yet sent', async () => {
    const { net, c } = await damaged();
    net.cut(0);
    await until(() => c.status.state !== 'live');
    c.resync();
    await c.open('a2');
    c.mutate('a2', 'createActivity', activityArgs({ title: 'Made offline' }));
    c.resync();
    expect(c.status).toMatchObject({ resyncing: true, pending: 1 });
    net.restore(0);
    c.reconnect();
    await until(() => !c.status.resyncing && c.status.pending === 0);
    expect(c.snapshot('a1').version).toBe(1);
    expect([...c.snapshot('a1').all()].length).toBeGreaterThan(0);
    expect(c.snapshot('a2').version).toBe(1);
  });
});
