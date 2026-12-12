// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BootstrapResponse } from '@sync/domain';
import { fetchBootstrap } from '../src/shell/App';

const config = (title: string) => ({ config: { organization: { title } } }) as unknown as BootstrapResponse;
const answer = (body: BootstrapResponse) => vi.fn(async () => Response.json(body));

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
});

describe("the site's config", () => {
  it('comes from the server, and a copy is kept', async () => {
    vi.stubGlobal('fetch', answer(config('CRT')));
    expect(await fetchBootstrap()).toEqual(config('CRT'));
    expect(JSON.parse(localStorage.getItem('bootstrap')!)).toEqual(config('CRT'));
  });

  it('fails without a copy when the server can’t be reached', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    await expect(fetchBootstrap()).rejects.toThrow('Failed to fetch');
  });

  it('opens from the copy offline, or when the server fails', async () => {
    localStorage.setItem('bootstrap', JSON.stringify(config('kept')));
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    expect(await fetchBootstrap()).toEqual(config('kept'));
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 502 })));
    expect(await fetchBootstrap()).toEqual(config('kept'));
    vi.stubGlobal('navigator', { onLine: false });
    expect(await fetchBootstrap()).toEqual(config('kept'));
  });

  it("doesn't wait long on a slow server when there's a copy, and keeps the late answer for next time", async () => {
    vi.useFakeTimers();
    localStorage.setItem('bootstrap', JSON.stringify(config('kept')));
    let reply!: (res: Response) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => (reply = resolve))));
    const opened = fetchBootstrap();
    await vi.advanceTimersByTimeAsync(3000);
    expect(await opened).toEqual(config('kept'));
    reply(Response.json(config('fresh')));
    await vi.waitFor(() => expect(JSON.parse(localStorage.getItem('bootstrap')!)).toEqual(config('fresh')));
  });
});
