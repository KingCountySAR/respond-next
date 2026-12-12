/**
 * Server-side sessions: who someone is (authentication), never what they may do. Their tier and
 * grants are worked out on each request (`access.ts`), so a change in their groups, or their removal
 * from the member directory, counts within minutes however long the session lives.
 *
 * The cookie holds a random secret; the store keeps only its SHA-256, which is also the session's
 * public id (the devices list names sessions by it). A session belongs to the site it was started on.
 * On a trusted device it lasts `TRUSTED_TTL_SECONDS` from when it was last used; otherwise a day from
 * sign-in. Postgres keeps them when there is one, so a server restart doesn't sign everyone out.
 */
import { createHash, randomBytes } from 'node:crypto';
import pg from 'pg';
import { currentTier, type Session, type Tier } from '@sync/domain';

export const SESSION_COOKIE = 'sync_session';
/** A session on a device someone didn't ask to be kept signed in on: a day, as the legacy app. */
export const SESSION_TTL_SECONDS = 60 * 60 * 24;
/** On a trusted device: until it's gone unused this long. */
export const TRUSTED_TTL_SECONDS = 60 * 60 * 24 * 180;
/** How often a session's last use (and a trusted one's expiry) is written: at most daily. */
export const TOUCH_AFTER_MS = 1000 * 60 * 60 * 24;

/** Who a session is for, and how they signed in. */
export type SessionData = Pick<Session, 'userId' | 'name' | 'email' | 'personRef' | 'class'> & {
  orgId: string;
  /** Dev sign-ins may choose their tier and be someone the directory doesn't know. */
  via: 'google' | 'dev';
  /** The tier a dev sign-in chose, in place of their groups'. */
  chosenTier?: Tier;
  /** Kept signed in on this device. */
  trusted: boolean;
  /** What the device is, from its user agent, for the devices list. */
  device?: string;
  createdAt: number;
};

export interface StoredSession {
  /** The public id: the secret's hash. */
  id: string;
  data: SessionData;
  expires: number;
  lastSeenAt: number;
}

export interface SessionStore {
  /** A new session; its secret, for the cookie. */
  create(data: SessionData): Promise<string>;
  get(secret: string): Promise<StoredSession | undefined>;
  /** Marks it used now; a trusted one runs on from now. The new expiry, if it's still there. */
  touch(id: string): Promise<number | undefined>;
  /** This person's live sessions, newest first. */
  forPerson(personRef: string): Promise<StoredSession[]>;
  remove(id: string): Promise<void>;
  /** Every session of theirs, e.g. when the member directory no longer has them. */
  removePerson(personRef: string): Promise<void>;
}

export const sessionIdOf = (secret: string) => createHash('sha256').update(secret).digest('hex');
const newSecret = () => randomBytes(32).toString('base64url');
export const ttlOf = (data: Pick<SessionData, 'trusted'>) => (data.trusted ? TRUSTED_TTL_SECONDS : SESSION_TTL_SECONDS);

/** A stored session's chosen tier in today's names. */
const withCurrentTier = (data: SessionData): SessionData => (data.chosenTier ? { ...data, chosenTier: currentTier(data.chosenTier) } : data);

export class MemorySessionStore implements SessionStore {
  private readonly sessions = new Map<string, StoredSession>();

  constructor(private readonly now: () => number = Date.now) {}

  async create(data: SessionData): Promise<string> {
    const secret = newSecret();
    const id = sessionIdOf(secret);
    this.sessions.set(id, { id, data, expires: this.now() + ttlOf(data) * 1000, lastSeenAt: this.now() });
    return secret;
  }

  async get(secret: string): Promise<StoredSession | undefined> {
    return this.live(sessionIdOf(secret));
  }

  async touch(id: string): Promise<number | undefined> {
    const found = this.live(id);
    if (!found) return undefined;
    found.lastSeenAt = this.now();
    if (found.data.trusted) found.expires = this.now() + TRUSTED_TTL_SECONDS * 1000;
    return found.expires;
  }

  async forPerson(personRef: string): Promise<StoredSession[]> {
    return [...this.sessions.keys()]
      .map((id) => this.live(id))
      .filter((s): s is StoredSession => s?.data.personRef === personRef)
      .sort((a, b) => b.lastSeenAt - a.lastSeenAt)
      .map((s) => ({ ...s }));
  }

  async remove(id: string): Promise<void> {
    this.sessions.delete(id);
  }

  async removePerson(personRef: string): Promise<void> {
    for (const [id, s] of this.sessions) if (s.data.personRef === personRef) this.sessions.delete(id);
  }

  private live(id: string): StoredSession | undefined {
    const found = this.sessions.get(id);
    if (found && found.expires <= this.now()) this.sessions.delete(id);
    return found && found.expires > this.now() ? found : undefined;
  }
}

// `sessions` kept the secret itself and the tier its sign-in gave: dropped, so everyone signs in
// once more after this change.
const SCHEMA = `
DROP TABLE IF EXISTS sessions;
CREATE TABLE IF NOT EXISTS auth_sessions (
  id         text PRIMARY KEY,
  person_ref text NOT NULL,
  data       jsonb NOT NULL,
  expires    timestamptz NOT NULL,
  last_seen  timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS auth_sessions_person ON auth_sessions (person_ref);`;

type Row = { id: string; data: SessionData; expires: Date; last_seen: Date };
const stored = (row: Row): StoredSession => ({ id: row.id, data: withCurrentTier(row.data), expires: row.expires.getTime(), lastSeenAt: row.last_seen.getTime() });

export class PostgresSessionStore implements SessionStore {
  private constructor(private readonly pool: pg.Pool) {}

  static async connect(url: string): Promise<PostgresSessionStore> {
    const pool = new pg.Pool({ connectionString: url });
    await pool.query(SCHEMA);
    await pool.query('DELETE FROM auth_sessions WHERE expires <= now()');
    return new PostgresSessionStore(pool);
  }

  async create(data: SessionData): Promise<string> {
    const secret = newSecret();
    await this.pool.query(`INSERT INTO auth_sessions (id, person_ref, data, expires, last_seen) VALUES ($1, $2, $3, now() + make_interval(secs => $4), now())`, [
      sessionIdOf(secret),
      data.personRef,
      data,
      ttlOf(data),
    ]);
    return secret;
  }

  async get(secret: string): Promise<StoredSession | undefined> {
    const { rows } = await this.pool.query<Row>('SELECT id, data, expires, last_seen FROM auth_sessions WHERE id = $1 AND expires > now()', [sessionIdOf(secret)]);
    return rows[0] && stored(rows[0]);
  }

  async touch(id: string): Promise<number | undefined> {
    const { rows } = await this.pool.query<{ expires: Date }>(
      `UPDATE auth_sessions SET last_seen = now(),
         expires = CASE WHEN (data->>'trusted')::boolean THEN now() + make_interval(secs => $2) ELSE expires END
       WHERE id = $1 AND expires > now() RETURNING expires`,
      [id, TRUSTED_TTL_SECONDS],
    );
    return rows[0]?.expires.getTime();
  }

  async forPerson(personRef: string): Promise<StoredSession[]> {
    const { rows } = await this.pool.query<Row>('SELECT id, data, expires, last_seen FROM auth_sessions WHERE person_ref = $1 AND expires > now() ORDER BY last_seen DESC', [personRef]);
    return rows.map(stored);
  }

  async remove(id: string): Promise<void> {
    await this.pool.query('DELETE FROM auth_sessions WHERE id = $1', [id]);
  }

  async removePerson(personRef: string): Promise<void> {
    await this.pool.query('DELETE FROM auth_sessions WHERE person_ref = $1', [personRef]);
  }

  close(): Promise<void> {
    return this.pool.end();
  }
}

/** A short name for a device, from its user agent: "Chrome on Android", say. */
export function deviceLabel(userAgent: string | undefined): string | undefined {
  if (!userAgent) return undefined;
  const os = [
    [/iPhone|iPad|iPod/, 'iOS'],
    [/Android/, 'Android'],
    [/Windows/, 'Windows'],
    [/Mac OS X|Macintosh/, 'macOS'],
    [/CrOS/, 'ChromeOS'],
    [/Linux/, 'Linux'],
  ].find(([re]) => (re as RegExp).test(userAgent))?.[1] as string | undefined;
  // Order matters: Edge and Opera say Chrome too, and Chrome says Safari.
  const browser = [
    [/Edg\//, 'Edge'],
    [/OPR\/|Opera/, 'Opera'],
    [/Firefox\/|FxiOS/, 'Firefox'],
    [/Chrome\/|CriOS/, 'Chrome'],
    [/Safari\//, 'Safari'],
  ].find(([re]) => (re as RegExp).test(userAgent))?.[1] as string | undefined;
  return browser && os ? `${browser} on ${os}` : (browser ?? os ?? 'Unknown device');
}
