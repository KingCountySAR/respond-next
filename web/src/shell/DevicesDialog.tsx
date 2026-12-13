/**
 * The devices they're signed in on, on this site: when each was last used, whether it's kept signed
 * in, and a button to sign it out (a lost phone, say). Signing this device out is signing out.
 */
import { Alert, Button, DialogActions, DialogContent, DialogTitle, List, ListItem, ListItemText, Typography } from '@mui/material';
import { formatDistanceToNow } from 'date-fns';
import { useCallback, useEffect, useState } from 'react';
import type { DeviceSession } from '@sync/domain';
import { useApi } from './api';
import { useAuth } from './auth';
import { AppDialog } from './dialogs/AppDialog';

export function DevicesDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const api = useApi();
  const { signOut } = useAuth();
  const [devices, setDevices] = useState<DeviceSession[] | undefined>();
  const [error, setError] = useState<string | undefined>();

  const load = useCallback(() => {
    api.devices().then(setDevices, (err: unknown) => setError(err instanceof Error ? err.message : String(err)));
  }, [api]);
  useEffect(() => {
    if (open) load();
  }, [open, load]);

  const signOutDevice = async (device: DeviceSession) => {
    if (device.current) {
      onClose();
      await signOut();
      return;
    }
    try {
      await api.signOutDevice(device.id);
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <AppDialog fullWidth={true} onClose={onClose} open={open}>
      <DialogTitle>Signed-in devices</DialogTitle>
      <DialogContent>
        {error && <Alert severity="error">{error}</Alert>}
        {!devices && !error && <Typography>Loading…</Typography>}
        <List dense>
          {devices?.map((d) => (
            <ListItem
              key={d.id}
              disableGutters
              secondaryAction={
                <Button size="small" onClick={() => void signOutDevice(d)}>
                  Sign out
                </Button>
              }
            >
              <ListItemText
                primary={`${d.device}${d.current ? ' (this device)' : ''}`}
                secondary={`${d.current ? 'In use now' : `Last used ${formatDistanceToNow(d.lastSeenAt, { addSuffix: true })}`} · ${d.trusted ? 'kept signed in' : 'signed in for a day'}`}
              />
            </ListItem>
          ))}
        </List>
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose}>Close</Button>
      </DialogActions>
    </AppDialog>
  );
}
