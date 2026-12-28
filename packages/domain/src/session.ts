import type { ActivityViewer, Tier } from './viewer';

/** Who is signed in on this site (`GET /api/auth/session`). */
export interface Session {
  userId: string;
  name: string;
  email: string;
  /** The person this user is, e.g. `kcsara:85205`, or `adhoc:<email>` for someone the provider doesn't know. */
  personRef: string;
  /** What their groups give them, everywhere; grants from a manager add to it on particular missions. */
  tier: Tier;
  class: ActivityViewer['class'];
  /** Site admins and organization admins may open the organization admin page. */
  admin: boolean;
}

export interface SessionResponse {
  session: Session | null;
  /** Why there is none, when they were signed out for it, e.g. removed from the member directory. */
  error?: string;
}

/**
 * The development sign-in (`POST /api/auth/dev`): who to be, by email. Someone the member provider
 * doesn't know signs in under `name` instead. `personRef` (with `name`) is someone in particular,
 * without asking the provider. Without `tier`, a member's comes from their groups, as for a real
 * sign-in; anyone else is respond.
 */
export interface DevSignInRequest {
  email: string;
  name?: string;
  personRef?: string;
  tier?: Tier;
  class: ActivityViewer['class'];
  /** Keep them signed in on this device (until it goes unused for 180 days), not for a day. */
  trusted?: boolean;
}

/** One of the signed-in person's sessions, on some device (`GET /api/auth/devices`). */
export interface DeviceSession {
  /** Its public id, for `DELETE /api/auth/devices/:id`. */
  id: string;
  /** What the device is, e.g. "Chrome on Android". */
  device: string;
  trusted: boolean;
  createdAt: number;
  lastSeenAt: number;
  expires: number;
  /** The session this request came with. */
  current: boolean;
}

export interface DevicesResponse {
  devices: DeviceSession[];
}

export const viewerOfSession = (s: Pick<Session, 'userId' | 'tier' | 'class' | 'personRef' | 'name'>): ActivityViewer => ({ userId: s.userId, tier: s.tier, class: s.class, personRef: s.personRef, name: s.name });

/** A tier someone managing an activity gave a person on one activity, beside what their groups give them. */
export interface TierGrant {
  tier: Tier;
  /** The granter's email. */
  grantedBy: string;
  grantedAt: number;
}

/** `GET /api/activities/:activityId/grants/:personRef`. */
export interface GrantResponse {
  grant: TierGrant | null;
}

/** `PUT /api/activities/:activityId/grants/:personRef`: someone on the activity's roster gets this tier there. */
export interface GrantRequest {
  tier: 'manage';
}
