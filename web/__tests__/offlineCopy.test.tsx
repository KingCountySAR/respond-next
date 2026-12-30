// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { activityArgs } from '../../packages/domain/__tests__/helpers';
import { syncedLabel } from '../src/shell/ConnectionMenu';
import { ACTIVITY, TITLE, serverWithActivity, signIn } from './app';

let server: Awaited<ReturnType<typeof serverWithActivity>>;

beforeEach(async () => {
  server = await serverWithActivity();
  // A finished training: nothing to keep current.
  await server.seed.open('done');
  server.seed.mutate('done', 'createActivity', activityArgs({ kind: 'training', title: 'Old training' }));
  server.seed.mutate('done', 'closeActivity', {});
});

afterEach(() => {
  cleanup();
  server.stop();
});

const subscribers = async (id: string) => (await server.net.hub.actor(id)).subscriberCount;

describe('the offline copy', () => {
  it('keeps every open activity current from any page, not just the one on screen', async () => {
    server.renderApp('/');
    await signIn('Dana Field', 'kcsara:7');
    await screen.findAllByText(TITLE, { selector: 'h6' });
    // Home, not the mission's page: the mission is subscribed anyway (the seed client, and this app).
    await waitFor(async () => expect(await subscribers(ACTIVITY)).toBe(2));
    expect(await subscribers('done')).toBe(1); // the seed only
  });

  it('shows how old it is when the connection drops', async () => {
    server.renderApp('/');
    await signIn('Dana Field', 'kcsara:7');
    await waitFor(() => expect(screen.getByTitle('Connected')).toBeTruthy());
    expect(screen.queryByLabelText(/^As of/)).toBeNull();
    // Long enough for a pong: until one, it hasn't known it was up to date.
    await new Promise((r) => setTimeout(r, 100));

    server.net.cut(1); // the first app rendered is client 1
    const label = await screen.findByLabelText(/^As of/);
    expect(label.textContent).toMatch(/\d:\d\d/);
    expect(label.closest('[title]')?.getAttribute('title')).toMatch(/^Offline\. Showing what was known at \d/);
  });
});

describe('the connection menu', () => {
  it('refreshes everything while connected, and says when it has', async () => {
    server.renderApp('/');
    await signIn('Dana Field', 'kcsara:7');
    fireEvent.click(await screen.findByTitle('Connected'));
    const refresh = await screen.findByRole('menuitem', { name: 'Refresh everything' });
    // Not the status above it.
    await waitFor(() => expect(document.activeElement).toBe(refresh));
    fireEvent.click(refresh);
    expect(await screen.findByText(/^Refreshed at \d/)).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'Refresh everything' }).getAttribute('aria-disabled')).toBeNull();
  });

  it('offers to try again when offline, rather than wait', async () => {
    server.renderApp('/');
    await signIn('Dana Field', 'kcsara:7');
    fireEvent.click(await screen.findByTitle('Connected'));
    server.net.cut(1);
    const retry = await screen.findByRole('menuitem', { name: 'Try again now' });
    expect(screen.queryByRole('menuitem', { name: 'Refresh everything' })).toBeNull();
    server.net.restore(1);
    fireEvent.click(retry);
    expect(await screen.findByRole('menuitem', { name: 'Reconnect' }, { timeout: 400 })).toBeTruthy(); // the first automatic retry is after 500 ms or more
  });
});

describe('syncedLabel', () => {
  const at = new Date(2026, 11, 12, 14, 32).getTime();
  const later = (hours: number) => at + hours * 60 * 60 * 1000;
  it('is the time for the last 12 hours, even across midnight', () => {
    expect(syncedLabel(at, later(3)).text).toMatch(/^(2:32|14:32)/);
    expect(syncedLabel(at, later(11.9)).phrase).toMatch(/^at (2:32|14:32)/);
  });
  it('is how many hours ago past 12 hours', () => {
    expect(syncedLabel(at, later(12))).toEqual({ text: '12hr', phrase: '12 hours ago' });
    expect(syncedLabel(at, later(14.5))).toEqual({ text: '14hr', phrase: '14 hours ago' });
  });
  it('is how many days ago past two days', () => {
    expect(syncedLabel(at, later(47.9)).text).toBe('47hr');
    expect(syncedLabel(at, later(75))).toEqual({ text: '3d', phrase: '3 days ago' });
  });
});
