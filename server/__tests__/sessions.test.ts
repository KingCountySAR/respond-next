import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { ACCESS_CHANGED, PROTOCOL, randomId } from '@sync/core';
import { ACTIVITY_LIST_ID, type DevicesResponse, type SessionResponse } from '@sync/domain';
import { AccessCache, ACCESS_TTL_MS } from '../src/access';
import type { SyncAppOptions } from '../src/app';
import { MemoryGrantStore } from '../src/grants';
import { FixtureDirectory, fixtureMembers } from '../src/members';
import { MemberProviders } from '../src/memberProviders';
import { OrganizationStore } from '../src/organizations';
import { deviceLabel, MemorySessionStore, PostgresSessionStore, SESSION_TTL_SECONDS, sessionIdOf, TRUSTED_TTL_SECONDS, type SessionData } from '../src/sessions';
import { testApp, testSeed } from './helpers';

const DAY = 24 * 60 * 60 * 1000;
const BO = 'kcsara:1';
const identity = (more: Partial<SessionData> = {}): SessionData => ({
  userId: BO,
  name: 'Bo Okafor',
  email: 'bo.okafor@crt.example.org',
  personRef: BO,
  class: 'member',
  orgId: 'org-crt',
  via: 'google',
  trusted: false,
  createdAt: 0,
  ...more,
});

describe('the session store', () => {
  it('keeps only the secret’s hash, and ends a session a day after sign-in', async () => {
    let now = 1_000_000;
    const store = new MemorySessionStore(() => now);
    const secret = await store.create(identity());
    const found = await store.get(secret);
    expect(found?.id).toBe(sessionIdOf(secret));
    expect(found?.id).not.toBe(secret);
    expect(await store.get(found!.id)).toBeUndefined();
    // Using it doesn't keep it.
    now += DAY - 1000;
    await store.touch(found!.id);
    now += 2000;
    expect(await store.get(secret)).toBeUndefined();
  });

  it('keeps a trusted device signed in while it’s used, until 180 days unused', async () => {
    let now = 1_000_000;
    const store = new MemorySessionStore(() => now);
    const secret = await store.create(identity({ trusted: true }));
    const { id } = (await store.get(secret))!;
    for (let i = 0; i < 3; i++) {
      now += 170 * DAY;
      expect(await store.touch(id)).toBe(now + TRUSTED_TTL_SECONDS * 1000);
    }
    now += TRUSTED_TTL_SECONDS * 1000 + 1;
    expect(await store.get(secret)).toBeUndefined();
  });

  it("lists and removes a person's sessions", async () => {
    let now = 1_000_000;
    const store = new MemorySessionStore(() => now);
    const first = await store.create(identity());
    now += 1000;
    const second = await store.create(identity({ trusted: true }));
    await store.create(identity({ personRef: 'kcsara:2', userId: 'kcsara:2' }));
    expect((await store.forPerson(BO)).map((s) => s.id)).toEqual([sessionIdOf(second), sessionIdOf(first)]);
    await store.removePerson(BO);
    expect(await store.forPerson(BO)).toEqual([]);
    expect(await store.forPerson('kcsara:2')).toHaveLength(1);
  });

  it('names devices from their user agents', () => {
    expect(deviceLabel('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36')).toBe('Chrome on Android');
    expect(deviceLabel('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1')).toBe('Safari on iOS');
    expect(deviceLabel('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0')).toBe('Edge on Windows');
    expect(deviceLabel(undefined)).toBeUndefined();
  });
});

const maxAgeOf = (res: Response) => Number(/Max-Age=(\d+)/.exec(res.headers.get('set-cookie') ?? '')?.[1]);

describe('trusted devices', () => {
  it('keep the cookie 180 days when asked, a day otherwise', async () => {
    const { client } = testApp();
    expect(maxAgeOf(await client().signIn('bo.okafor@crt.example.org', { trusted: true }))).toBe(TRUSTED_TTL_SECONDS);
    expect(maxAgeOf(await client().signIn('bo.okafor@crt.example.org'))).toBe(SESSION_TTL_SECONDS);
  });

  it("are listed for their person on this site, and any may be signed out", async () => {
    const { client } = testApp();
    const phone = client();
    await phone.signIn('bo.okafor@crt.example.org', { trusted: true });
    const laptop = client();
    await laptop.signIn('bo.okafor@crt.example.org');
    await client('rmr.localhost').signIn('bo.okafor@crt.example.org');
    const kai = client();
    await kai.signIn('kai.lindqvist@crt.example.org');

    const { devices } = (await laptop.json<DevicesResponse>('/api/auth/devices')).body;
    // This one (the laptop's), and the phone's; not RMR's site's, nor Kai's.
    expect(devices.map((d) => [d.trusted, d.current]).sort()).toEqual([
      [false, true],
      [true, false],
    ]);
    const phoneId = devices.find((d) => d.trusted)!.id;
    expect((await laptop.request(`/api/auth/devices/${phoneId}`, { method: 'DELETE' })).status).toBe(200);
    expect((await phone.json<SessionResponse>('/api/auth/session')).body.session).toBeNull();
    expect((await laptop.json<SessionResponse>('/api/auth/session')).body.session?.personRef).toBe('kcsara:3');
    // Someone else's session isn't theirs to end.
    const laptopId = devices.find((d) => d.current)!.id;
    expect((await kai.request(`/api/auth/devices/${laptopId}`, { method: 'DELETE' })).status).toBe(404);
    expect((await laptop.json<SessionResponse>('/api/auth/session')).body.session).not.toBeNull();
    expect((await client().request('/api/auth/devices')).status).toBe(401);
  });
});

/**
 * A server whose member directory can change under it: Bo (kcsara:1, a manager through CRT's
 * Medical group) and Kai (kcsara:2), and a clock for the access cache.
 */
function changingDirectory(options: Partial<SyncAppOptions> = {}) {
  const seed = testSeed();
  seed.organizations[1]!.memberTiers = { Medical: 'manage' };
  seed.organizations[1]!.hostnames.push('127.0.0.1');
  const organizations = OrganizationStore.memory(seed);
  const crt = fixtureMembers('kcsara', [['Bo', 'Okafor', 'Medical'], ['Kai', 'Lindqvist']], 'crt.example.org');
  const members = new MemberProviders(organizations, () => new FixtureDirectory({ CRT: crt }));
  const grants = new MemoryGrantStore();
  const clock = { now: Date.now() };
  const access = new AccessCache({ members, grants }, { now: () => clock.now });
  const app = testApp({ organizations, members, grants, access, ...options });
  const bo = crt[0]!;
  return {
    ...app,
    clock,
    later: () => (clock.now += ACCESS_TTL_MS + 1),
    dropMedical: () => (bo.groups = []),
    removeBo: () => crt.splice(0, 1),
  };
}

describe('access', () => {
  it('follows changes to their groups within minutes, without signing in again', async () => {
    const { client, dropMedical, later } = changingDirectory();
    const bo = client();
    await bo.signIn('bo.okafor@crt.example.org', { tier: undefined, trusted: true });
    expect((await bo.json<SessionResponse>('/api/auth/session')).body.session?.tier).toBe('manage');
    dropMedical();
    expect((await bo.json<SessionResponse>('/api/auth/session')).body.session?.tier).toBe('manage');
    later();
    expect((await bo.json<SessionResponse>('/api/auth/session')).body.session?.tier).toBe('respond');
  });

  it('ends every session of someone removed from the member directory', async () => {
    const { app, removeBo, later, sessions } = changingDirectory();
    // As Google sign-in makes them: on two devices.
    const phone = await sessions.create(identity({ trusted: true }));
    const laptop = await sessions.create(identity());
    const get = (path: string, secret: string) => app.request(`${path}?session=${secret}`, { headers: { host: 'crt.localhost' } });
    expect((await get('/api/activities', phone)).status).toBe(200);

    removeBo();
    expect((await get('/api/activities', phone)).status).toBe(200);
    later();
    const refused = await get('/api/activities', phone);
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toBe("You're no longer in the member directory.");
    expect(await sessions.forPerson(BO)).toEqual([]);
    expect(((await (await get('/api/auth/session', laptop)).json()) as SessionResponse).session).toBeNull();
  });

  it('lets dev sign-ins be people the directory has lost', async () => {
    const { client, removeBo, later } = changingDirectory();
    const bo = client();
    await bo.signIn('bo.okafor@crt.example.org', { tier: undefined });
    removeBo();
    later();
    expect((await bo.json<SessionResponse>('/api/auth/session')).body.session).toMatchObject({ personRef: BO, tier: 'respond' });
  });
});

describe('open sync connections', () => {
  /** The server listening on 127.0.0.1 (one of CRT's hostnames here), and a connection for a session. */
  async function listening(options?: Partial<SyncAppOptions>) {
    const server = changingDirectory(options);
    const http = serve({ fetch: server.app.fetch, port: 0, hostname: '127.0.0.1' });
    server.injectWebSocket(http);
    await new Promise<void>((resolve) => (http.listening ? resolve() : http.once('listening', () => resolve())));
    const base = `127.0.0.1:${(http.address() as AddressInfo).port}`;
    const signIn = async (email: string) => {
      const res = await fetch(`http://${base}/api/auth/dev?token=1`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email, class: 'member' }) });
      return ((await res.json()) as { token: string }).token;
    };
    const connect = async (secret: string) => {
      const ws = new WebSocket(`ws://${base}/api/sync?session=${secret}`, PROTOCOL);
      const closed = new Promise<number>((resolve) => ws.addEventListener('close', (e) => resolve(e.code)));
      await new Promise((resolve, reject) => {
        ws.addEventListener('open', resolve);
        ws.addEventListener('error', reject);
      });
      return { ws, closed };
    };
    return { ...server, signIn, connect, stop: () => new Promise((resolve) => http.close(resolve)) };
  }

  it('are closed when their access changes, or their session ends', async () => {
    const server = await listening();
    try {
      const bo = await server.connect(await server.signIn('bo.okafor@crt.example.org'));
      const kai = await server.connect(await server.signIn('kai.lindqvist@crt.example.org'));
      const kaiAgain = await server.connect(await server.signIn('kai.lindqvist@crt.example.org'));
      await server.checkConnections();
      expect([bo, kai, kaiAgain].map(({ ws }) => ws.readyState)).toEqual([WebSocket.OPEN, WebSocket.OPEN, WebSocket.OPEN]);

      // Bo leaves the Medical group: no longer a manager.
      server.dropMedical();
      server.later();
      await server.checkConnections();
      expect(await bo.closed).toBe(ACCESS_CHANGED);

      // One of Kai's sessions is signed out (from the devices list, say): only its connection closes.
      const [newest] = await server.sessions.forPerson('kcsara:2');
      await server.sessions.remove(newest!.id);
      await server.checkConnections();
      expect(await kaiAgain.closed).toBe(ACCESS_CHANGED);
      expect(kai.ws.readyState).toBe(WebSocket.OPEN);
      kai.ws.close();
    } finally {
      await server.stop();
    }
  });

  it('are logged when they start with no copy, and when someone asks for a full sync', async () => {
    const lines: string[] = [];
    const server = await listening({ syncLog: (line) => lines.push(line) });
    try {
      const { ws, closed } = await server.connect(await server.signIn('bo.okafor@crt.example.org'));
      const send = (msg: object) => ws.send(JSON.stringify(msg));
      // New to an activity, as everyone is to each new mission: nothing to log.
      send({ t: 'hello', clientId: 'c1', build: 'test', subs: [{ activityId: ACTIVITY_LIST_ID, since: 0 }, { activityId: 'a1', since: 0 }] });
      await vi.waitFor(() => expect(lines).toHaveLength(2));
      expect(lines[1]).toMatch(/^sync: kcsara:1 on 127\.0\.0\.1 \(.+\) started with no saved copy$/);
      // Catching up isn't a full sync.
      send({ t: 'sub', activityId: ACTIVITY_LIST_ID, since: 1 });
      send({ t: 'sub', activityId: ACTIVITY_LIST_ID, since: 0 });
      send({ t: 'sub', activityId: 'a1', since: 0 });
      ws.close(4002, 'reconnect asked for');
      await closed;
      await vi.waitFor(() => expect(lines).toHaveLength(4));
      expect(lines[2]).toMatch(/ asked for a full sync$/);
      expect(lines[3]).toMatch(/: 4002 "reconnect asked for"$/);
    } finally {
      await server.stop();
    }
  });

  it('are logged as they open, close and are refused', async () => {
    const lines: string[] = [];
    const access = new AccessCache({});
    const server = await listening({ syncLog: (line) => lines.push(line), access });
    try {
      const secret = await server.signIn('bo.okafor@crt.example.org');
      const bo = await server.connect(secret);
      bo.ws.close(4000, 'bye\nsync: forged');
      await bo.closed;
      await vi.waitFor(() => expect(lines).toHaveLength(2));
      expect(lines[0]).toMatch(/^sync: kcsara:1 on 127\.0\.0\.1 \(.+\) connected$/);
      expect(lines[1]).toMatch(/disconnected after 0 s: 4000 "bye\\nsync: forged"$/);

      await expect(server.connect('no-such-session')).rejects.toBeDefined();
      expect(lines[2]).toMatch(/^sync: refused on 127\.0\.0\.1 \(.+\) after \d+ ms: HTTP 401 Not signed in$/);

      // The member directory doesn't answer.
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(access, 'of').mockRejectedValue(new Error('cedar: no answer within 10 s'));
      await expect(server.connect(secret)).rejects.toBeDefined();
      expect(lines[3]).toMatch(/: HTTP 500 cedar: no answer within 10 s$/);
      expect(warn).toHaveBeenCalledWith("couldn't check kcsara:1's access on CRT, for /api/sync: cedar: no answer within 10 s");
      warn.mockRestore();
      error.mockRestore();
    } finally {
      await server.stop();
    }
  });
});

const POSTGRES_BASE = process.env.TEST_DATABASE_URL ?? 'postgres://sync:sync@localhost:5433/sync';
async function admin(sql: string): Promise<boolean> {
  const c = new pg.Client({ connectionString: POSTGRES_BASE, connectionTimeoutMillis: 1500 });
  try {
    await c.connect();
  } catch {
    return false;
  }
  try {
    await c.query(sql);
    return true;
  } finally {
    await c.end();
  }
}
const hasPostgres = await admin('SELECT 1');

describe('postgres session store', () => {
  it.runIf(hasPostgres)('keeps sessions by hash, slides trusted ones, and ends a person’s', async () => {
    const name = `sync_test_${randomId().slice(0, 8).toLowerCase().replace(/[^a-z0-9]/g, '_')}`;
    await admin(`CREATE DATABASE ${name}`);
    const url = new URL(POSTGRES_BASE);
    url.pathname = `/${name}`;
    try {
      const store = await PostgresSessionStore.connect(url.toString());
      const db = new pg.Client({ connectionString: url.toString() });
      await db.connect();
      const trusted = await store.create(identity({ trusted: true, chosenTier: 'command' as never }));
      const daily = await store.create(identity());
      await store.create(identity({ personRef: 'kcsara:2', userId: 'kcsara:2' }));
      const found = (await store.get(trusted))!;
      expect(found).toMatchObject({ id: sessionIdOf(trusted), data: { personRef: BO, trusted: true, chosenTier: 'manage' } });
      expect((await db.query('SELECT count(*)::int AS n FROM auth_sessions WHERE id = $1', [trusted])).rows[0].n).toBe(0);

      // Unused for 170 days, then used: 180 more from now. The daily one keeps its expiry.
      await db.query("UPDATE auth_sessions SET last_seen = now() - interval '170 days', expires = now() + interval '10 days'");
      const expires = await store.touch(found.id);
      expect(expires! - Date.now()).toBeGreaterThan(TRUSTED_TTL_SECONDS * 1000 - 60_000);
      const dailyId = sessionIdOf(daily);
      expect(await store.touch(dailyId)).toBeLessThan(Date.now() + 11 * DAY);
      expect((await store.forPerson(BO)).map((s) => s.id).sort()).toEqual([found.id, dailyId].sort());

      await db.query("UPDATE auth_sessions SET expires = now() - interval '1 second' WHERE id = $1", [dailyId]);
      expect(await store.get(daily)).toBeUndefined();
      expect(await store.touch(dailyId)).toBeUndefined();
      await store.removePerson(BO);
      expect(await store.forPerson(BO)).toEqual([]);
      expect(await store.forPerson('kcsara:2')).toHaveLength(1);
      await db.end();
      await store.close();
    } finally {
      await admin(`DROP DATABASE ${name} WITH (FORCE)`);
    }
  });
});
