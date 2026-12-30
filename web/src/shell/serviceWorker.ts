/**
 * The service worker (src/sw.js), in builds: it keeps the app's files so the app opens offline. A
 * new version installs in the background and waits; `useUpdateReady` says when one does, and
 * `applyUpdate` reloads into it. The worker is asked to check for one whenever the app comes back to
 * the foreground, as an installed app may stay open for days.
 */
import { useSyncExternalStore } from 'react';

let waiting: ServiceWorker | undefined;
const listeners = new Set<() => void>();
let updating = false;

function setWaiting(worker: ServiceWorker) {
  waiting = worker;
  for (const l of listeners) l();
}

export function registerServiceWorker(): void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  const sw = navigator.serviceWorker;
  // Only a reload the user asked for: the first worker's taking over the page changes the controller too.
  sw.addEventListener('controllerchange', () => updating && window.location.reload());
  window.addEventListener('load', async () => {
    let registration: ServiceWorkerRegistration;
    try {
      registration = await sw.register('/sw.js');
    } catch (err) {
      console.warn("The service worker didn't register; the app won't open offline", err);
      return;
    }
    // A new version, rather than the first: there's a worker in charge already.
    const installed = (worker: ServiceWorker | null) => worker && sw.controller && setWaiting(worker);
    installed(registration.waiting);
    registration.addEventListener('updatefound', () => {
      const worker = registration.installing;
      worker?.addEventListener('statechange', () => worker.state === 'installed' && installed(worker));
    });
    document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && void registration.update().catch(() => {}));
  });
}

/** Whether a new version is ready, waiting for `applyUpdate`. */
export function useUpdateReady(): boolean {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => !!waiting,
  );
}

/** Reloads into the new version. */
export function applyUpdate(): void {
  if (!waiting) return;
  updating = true;
  waiting.postMessage({ type: 'skip-waiting' });
}
