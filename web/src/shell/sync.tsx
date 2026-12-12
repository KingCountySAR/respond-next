/**
 * One SyncClient for the signed-in session, shared by every page. Sections open activities on it
 * through `ActivityLayout`; it keeps them offline-ready in IndexedDB.
 *
 * Every open (not closed) activity they can see stays subscribed while the app runs, not just the
 * one on screen: someone who looks at the app anywhere before driving out of coverage has every
 * active mission as it was then.
 */
import { createContext, useContext, useEffect, useMemo, type ReactNode } from 'react';
import { IndexedDbPersistence, SyncClient, WebSocketTransport, type ClientPersistence, type Transport } from '@sync/client';
import type { ActivityClient } from '@sync/model';
import { observer, useActivityList, useKeepOpen } from '@sync/model/react';
import { activityRegistry, clientViewerOn } from '@sync/domain';
import { useApi } from './api';
import { useAuth, viewerOf, type Session } from './auth';

export interface SyncOptions {
  /** Tests pass an offline transport and memory persistence. */
  transport?: (session: Session) => Transport;
  persistence?: (session: Session) => ClientPersistence;
}

// The server knows who this is from the session cookie, which the browser sends with the upgrade.
const syncUrl = () => `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/api/sync`;

const SyncContext = createContext<ActivityClient | null>(null);

export function SyncProvider({ session, options = {}, children }: { session: Session; options?: SyncOptions; children: ReactNode }) {
  const api = useApi();
  const client = useMemo(
    () =>
      new SyncClient({
        registry: activityRegistry,
        viewer: viewerOf(session),
        // Managing a mission they have a grant on, or on any other kind of activity (members manage those).
        viewerIn: (_activityId, copy) => clientViewerOn(viewerOf(session), copy),
        transport: () => options.transport?.(session) ?? new WebSocketTransport(syncUrl()),
        // One store per user and tier: what's cached is that viewer's projection.
        persistence: options.persistence?.(session) ?? new IndexedDbPersistence(`sync:${session.userId}:${session.tier}`),
        // Completed activities are read once over HTTP rather than subscribed to (ActivityLayout).
        download: async (activityId) => (await api.activity(activityId)) ?? { version: 0, view: undefined, records: [] },
      }),
    // A client's viewer is fixed for its life, so a different session is a different client.
    [session.userId, session.tier, session.class, session.personRef],
  );

  useEffect(() => {
    void client.start();
    return () => client.stop();
  }, [client]);

  // A live connection dropping may be the server closing it because their access changed, or their
  // session ended: ask who they are now, and a different tier makes a new client.
  const { recheck } = useAuth();
  useEffect(() => {
    let wasLive = client.status.state === 'live';
    return client.onStatus(() => {
      const live = client.status.state === 'live';
      if (wasLive && !live) recheck();
      wasLive = live;
    });
  }, [client, recheck]);

  // Hidden, the page may be frozen or killed without warning: save now rather than shortly.
  useEffect(() => {
    const save = () => client.saveNow();
    const hidden = () => document.visibilityState === 'hidden' && save();
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('pagehide', save);
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      window.removeEventListener('pagehide', save);
    };
  }, [client]);

  return (
    <SyncContext.Provider value={client}>
      <KeepActiveOpen client={client} />
      {children}
    </SyncContext.Provider>
  );
}

const KeepActiveOpen = observer(function KeepActiveOpen({ client }: { client: ActivityClient }) {
  const list = useActivityList(client);
  const active = list?.activities.filter((a) => a.isActive).map((a) => a.id) ?? [];
  useKeepOpen(client, active);
  return null;
});

export function useSyncClient(): ActivityClient {
  const client = useContext(SyncContext);
  if (!client) throw new Error('useSyncClient must be used inside a SyncProvider');
  return client;
}
