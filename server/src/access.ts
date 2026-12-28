/**
 * What a signed-in person may do (authorization), worked out from the member directory and the
 * grants rather than kept in their session: their tier from their groups, and the activities a
 * manager granted them a tier on. Each person's is kept `ACCESS_TTL_MS`, so a change to their groups
 * counts within that (plus the directory's own cache: cedar's is 5 minutes); a grant change counts
 * at once (`forget`).
 *
 * Someone who signed in with Google and whom the directory no longer has has no access: `of` says
 * `undefined`, and the caller ends their sessions. Dev sign-ins may choose their tier and may be
 * people the directory doesn't know; visitors (`adhoc:`) are always respond.
 */
import { highestTier, type Tier } from '@sync/domain';
import type { MemberDetails } from './members';
import type { SessionData } from './sessions';
import type { People } from './signIn';

export const ACCESS_TTL_MS = 5 * 60 * 1000;

export interface Access {
  /** What their groups give them, everywhere (or what a dev sign-in chose). */
  tier: Tier;
  /** Tiers granted on particular activities, by activity id. */
  grants: Record<string, Tier>;
}

/** A person's directory entry (null: it has none) and grants, as last looked up. */
interface Found {
  member: MemberDetails | null;
  grants: Record<string, Tier>;
}

export class AccessCache {
  private readonly people = new Map<string, { found: Promise<Found>; until: number }>();

  constructor(
    private readonly sources: People,
    private readonly options: { ttlMs?: number; now?: () => number } = {},
  ) {}

  private now() {
    return (this.options.now ?? Date.now)();
  }

  /** What this session's person may do now; undefined when the directory no longer has them. */
  async of(session: Pick<SessionData, 'personRef' | 'via' | 'chosenTier'>): Promise<Access | undefined> {
    const adhoc = session.personRef.startsWith('adhoc:');
    const { member, grants } = await this.find(session.personRef, !adhoc);
    if (session.via === 'dev') return { tier: session.chosenTier ?? (adhoc ? 'respond' : (member?.tier ?? 'respond')), grants };
    if (adhoc) return { tier: 'respond', grants };
    return member ? { tier: member.tier, grants } : undefined;
  }

  /** Looks them up afresh next time, e.g. when their grants change. */
  forget(personRef: string): void {
    this.people.delete(personRef);
  }

  private find(personRef: string, inDirectory: boolean): Promise<Found> {
    const cached = this.people.get(personRef);
    if (cached && cached.until > this.now()) return cached.found;
    const found = (async (): Promise<Found> => ({
      member: (inDirectory ? await this.sources.members?.lookup(personRef) : undefined) ?? null,
      grants: (await this.sources.grants?.forPerson(personRef)) ?? {},
    }))();
    const entry = { found, until: this.now() + (this.options.ttlMs ?? ACCESS_TTL_MS) };
    this.people.set(personRef, entry);
    // A failed look-up isn't kept: the next request asks again.
    found.catch(() => this.people.get(personRef) === entry && this.people.delete(personRef));
    return found;
  }
}

/** Their tier on an activity: the higher of their own and any grant there. */
export function tierOn(access: Access, activityId: string): Tier {
  const granted = access.grants[activityId];
  return granted ? highestTier([access.tier, granted]) : access.tier;
}
