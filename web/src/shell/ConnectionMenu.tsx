import CloudIcon from '@mui/icons-material/Cloud';
import NoCloudIcon from '@mui/icons-material/CloudOff';
import { Divider, IconButton, ListSubheader, Menu, MenuItem, Typography } from '@mui/material';
import { useEffect, useState } from 'react';
import { useSyncStatus } from '@sync/client/react';
import { useAuth } from './auth';
import { useSyncClient } from './sync';

/**
 * The toolbar's cloud: whether the app is connected and, when it isn't, how old what it shows is.
 * Its menu says so in words, and has what someone can do about it.
 */
export function ConnectionMenu() {
  const client = useSyncClient();
  const { recheck } = useAuth();
  const status = useSyncStatus(client);
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const connected = status.state === 'live';
  const syncedAt = connected ? undefined : status.syncedAt;
  const now = useMinute(syncedAt !== undefined);
  const asOf = syncedAt === undefined ? undefined : syncedLabel(syncedAt, now);
  const label = connected ? 'Connected' : asOf ? `Offline. Showing what was known ${asOf.phrase}.` : 'Offline';

  // When the last full sync asked for here finished, to say so in the menu until it's closed.
  const [refresh, setRefresh] = useState<'asked' | number>();
  useEffect(() => {
    if (refresh === 'asked' && !status.resyncing) setRefresh(Date.now());
  }, [refresh, status.resyncing]);

  const close = () => {
    setAnchor(null);
    setRefresh(undefined);
  };
  const reconnect = () => {
    // It may be refused because their session ended, which looks the same as offline from here.
    recheck();
    client.reconnect();
  };

  return (
    <>
      <IconButton size="large" color="inherit" title={label} aria-label={label} aria-haspopup="true" onClick={(e) => setAnchor(e.currentTarget)} sx={{ gap: 0.5 }}>
        {connected ? <CloudIcon fontSize="medium" /> : <NoCloudIcon fontSize="medium" />}
        {asOf && (
          <Typography variant="caption" component="span" aria-label={`As of ${asOf.text}`}>
            {asOf.text}
          </Typography>
        )}
      </IconButton>
      <Menu anchorEl={anchor} open={!!anchor} onClose={close}>
        <ListSubheader sx={{ lineHeight: 1.5, py: 1 }}>
          <Typography variant="subtitle2" color="text.primary">
            {connected ? 'Connected' : status.state === 'connecting' ? 'Connecting…' : 'Offline'}
          </Typography>
          {!connected && <Typography variant="body2">{asOf ? `Showing what was known ${asOf.phrase}` : 'Not connected yet on this device'}</Typography>}
          {status.pending > 0 && (
            <Typography variant="body2">
              {status.pending} {status.pending === 1 ? 'change' : 'changes'} {connected ? 'being sent' : 'to send once connected'}
            </Typography>
          )}
          {typeof refresh === 'number' && <Typography variant="body2">Refreshed at {timeOf(refresh)}</Typography>}
        </ListSubheader>
        <Divider />
        {connected && (
          <MenuItem
            disabled={status.resyncing}
            onClick={() => {
              setRefresh('asked');
              client.resync();
            }}
          >
            {status.resyncing ? 'Refreshing…' : 'Refresh everything'}
          </MenuItem>
        )}
        <MenuItem onClick={reconnect}>{connected ? 'Reconnect' : 'Try again now'}</MenuItem>
      </Menu>
    </>
  );
}

const HOUR_MS = 60 * 60 * 1000;

const timeOf = (at: number) => new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/**
 * When it was last up to date: the time, for the last 12 hours; past that, how long ago (`14hr`, and
 * `3d` past two days), which says more than a time that could be yesterday's. `phrase` fits a sentence.
 */
export function syncedLabel(at: number, now = Date.now()): { text: string; phrase: string } {
  const hours = Math.floor((now - at) / HOUR_MS);
  if (hours < 12) {
    const time = timeOf(at);
    return { text: time, phrase: `at ${time}` };
  }
  if (hours < 48) return { text: `${hours}hr`, phrase: `${hours} hours ago` };
  const days = Math.floor(hours / 24);
  return { text: `${days}d`, phrase: `${days} days ago` };
}

/** The time now, updated each minute while `ticking`, so a label of how long ago keeps up. */
function useMinute(ticking: boolean): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!ticking) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}
