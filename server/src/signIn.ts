/**
 * Who someone signing in is. They're looked up by email (see `MemberProviders.byEmail`), and their
 * session is on the site they signed in on, whatever organization their email belongs to. What they
 * may do isn't settled here: it's worked out on each request (`access.ts`).
 */
import { z } from 'zod';
import { TIERS, currentTier, type Organization } from '@sync/domain';
import type { GrantStore } from './grants';
import type { MemberDetails } from './members';
import type { SessionData } from './sessions';

export const DevSignInRequest = z.object({
  email: z.string().trim().toLowerCase().email(),
  name: z.string().trim().optional(),
  personRef: z
    .string()
    .trim()
    .regex(/^[a-z0-9-]+:\S+$/, 'a person ref, like kcsara:101')
    .optional(),
  tier: z.preprocess(currentTier, z.enum(TIERS)).optional(),
  class: z.enum(['member', 'external']),
  trusted: z.boolean().optional(),
});

/** Who signed in, and how: the session's data, less what the device adds. */
export type Identity = Omit<SessionData, 'trusted' | 'device' | 'createdAt'>;

export type SignInResult = { ok: true; identity: Identity; trusted?: boolean } | { ok: false; status: 400 | 403; error: string };

/** Where identities and tiers come from: the member providers (groups) and the grants. */
export interface People {
  members?: {
    byEmail(email: string, siteOrgId: string): Promise<MemberDetails | undefined>;
    lookup(personRef: string): Promise<MemberDetails | undefined>;
  };
  grants?: Pick<GrantStore, 'forPerson'>;
}

/**
 * The development sign-in: anyone, by email, at the tier their groups give them or the one they
 * choose. Someone the member provider doesn't know needs a name, and takes part as `adhoc:<email>`.
 * With a person ref (and a name), they are that person, without asking the provider who the email is.
 */
export async function devSignIn(people: People, site: Organization, input: unknown): Promise<SignInResult> {
  const parsed = DevSignInRequest.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, status: 400, error: issue ? `${issue.path.join('.')}: ${issue.message}` : 'Invalid sign-in' };
  }
  const { email, name, tier, class: viewerClass, trusted } = parsed.data;
  const as = (personRef: string, sessionName: string): SignInResult => ({
    ok: true,
    identity: { userId: personRef, name: sessionName, email, personRef, class: viewerClass, orgId: site.id, via: 'dev', ...(tier && { chosenTier: tier }) },
    trusted,
  });
  // Impersonation: be this person, whoever the directory says the email is.
  if (parsed.data.personRef) return name ? as(parsed.data.personRef, name) : { ok: false, status: 400, error: 'name: needed with a person ref' };
  const found = await people.members?.byEmail(email, site.id);
  if (found) return as(found.member.personRef, found.member.name);
  if (!name) return { ok: false, status: 403, error: `${email} isn't in the member directory. Give a name to sign in as a visitor.` };
  return as(`adhoc:${email}`, name);
}

/**
 * Sign-in with a verified email (from Google): only someone the member directory knows, for now.
 * Visitors will come in by invitation.
 */
export async function memberSignIn(people: People, site: Organization, email: string): Promise<SignInResult> {
  const found = await people.members?.byEmail(email, site.id);
  if (!found) return { ok: false, status: 403, error: `${email} isn't in the member directory.` };
  const { personRef, name } = found.member;
  return { ok: true, identity: { userId: personRef, name, email, personRef, class: 'member', orgId: site.id, via: 'google' } };
}
