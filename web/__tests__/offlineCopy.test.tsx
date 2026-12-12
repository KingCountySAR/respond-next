// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { activityArgs } from '../../packages/domain/__tests__/helpers';
import { syncedLabel } from '../src/shell/ToolbarPage';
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
    expect(label.closest('[title]')?.getAttribute('title')).toMatch(/^Offline\. Showing what was known at /);
  });
});

describe('syncedLabel', () => {
  const at = new Date(2026, 11, 12, 14, 32).getTime();
  it('is the time on the same day', () => {
    expect(syncedLabel(at, new Date(2026, 11, 12, 18, 0).getTime())).toMatch(/^2:32|^14:32/);
  });
  it('includes the date on another day', () => {
    expect(syncedLabel(at, new Date(2026, 11, 13, 1, 0).getTime())).toMatch(/Dec.*12.*(2:32|14:32)/);
  });
});
