import { useEffect, useRef, useState } from 'react';
import { useRecurring } from '../db/hooks';
import { recordAutoPayments } from '../features/recurring/actions';
import { todayRome } from '../lib/dates';
import { formatCents } from '../lib/money';
import { autoPayPlan } from '../lib/recurring';
import { getSyncConfig, useSyncState } from '../sync/sync';
import { useToast } from './toast';

const MAX_WAIT_MS = 30_000;

/**
 * Renders nothing. Records RID (direct debit) recurrences that reached their due date, on app open
 * and whenever recurrences change. With sync configured it waits for the first sync attempt of the
 * session, so a device that was offline for a while starts from the latest data instead of
 * overwriting newer edits with a stale recurrence.
 */
export function AutoPayWatcher() {
  const toast = useToast();
  const today = todayRome();
  const recurring = useRecurring();
  const sync = useSyncState();
  const [syncConfigured, setSyncConfigured] = useState<boolean>();
  // Another tab may hold the sync lock, so this one never attempts: don't wait forever.
  const [waitedEnough, setWaitedEnough] = useState(false);
  const queue = useRef(Promise.resolve());

  useEffect(() => {
    void getSyncConfig().then((c) => setSyncConfigured(c !== null));
    const t = window.setTimeout(() => setWaitedEnough(true), MAX_WAIT_MS);
    return () => window.clearTimeout(t);
  }, []);

  const syncSettled =
    waitedEnough ||
    syncConfigured === false ||
    (syncConfigured === true &&
      !sync.running &&
      (sync.lastAttemptAt !== undefined || !navigator.onLine));
  const due = recurring?.some((r) => autoPayPlan(r, today) !== null) ?? false;

  useEffect(() => {
    if (!syncSettled || !due) return;
    queue.current = queue.current
      .then(async () => {
        const result = await recordAutoPayments(today);
        if (!result || result.recorded.length === 0) return;
        const parts = result.recorded.map(
          (x) =>
            `${x.name} ${formatCents(x.totalCents)}${x.count > 1 ? ` (${x.count} volte)` : ''}`,
        );
        toast({
          message: `Addebito RID registrato: ${parts.join(', ')}`,
          durationMs: 8000,
          action: { label: 'Annulla', onClick: () => void result.undo() },
        });
      })
      .catch((err: unknown) => console.error('RID recording failed', err));
  }, [syncSettled, due, recurring, today, toast]);

  return null;
}
