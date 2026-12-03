/** Recurring payment operations (atomic, always through repo). */
import { repo } from '../../db/repo';
import type { ISODate, Recurring, RecurringFrequency, Transaction, TxType } from '../../db/types';
import { advanceDueDate, anchorDayFor } from '../../lib/recurring';

export interface Payment {
  type: Exclude<TxType, 'transfer'>;
  amountCents: number;
  date: ISODate;
  accountId: string;
  activityId?: string;
  note: string;
}

export interface Undo {
  /** Puts everything back as it was before the action. */
  undo: () => Promise<void>;
}

/**
 * "Segna come pagata": records the transaction (linked by recurringId) and moves the recurrence to
 * its next due date, in one transaction.
 */
export async function markPaid(r: Recurring, p: Payment): Promise<Undo> {
  const previousDue = r.nextDueDate;
  const tx = await repo.atomically(async () => {
    const data: Omit<Transaction, 'id' | 'createdAt' | 'updatedAt' | 'deleted'> = {
      date: p.date,
      type: p.type,
      amountCents: p.amountCents,
      scope: r.scope,
      categoryId: r.categoryId,
      accountId: p.accountId,
      note: p.note,
      tags: [],
      recurringId: r.id,
    };
    if (r.scope === 'business' && p.activityId) data.activityId = p.activityId;
    const created = await repo.create('transactions', data);
    await repo.update('recurring', r.id, { nextDueDate: advanceDueDate(previousDue, r) });
    return created;
  });
  return {
    undo: () =>
      repo.atomically(async () => {
        await repo.softDelete('transactions', tx.id);
        await repo.update('recurring', r.id, { nextDueDate: previousDue });
      }),
  };
}

/** Skips the current occurrence without recording anything. */
export async function skipOccurrence(r: Recurring): Promise<Undo> {
  const previousDue = r.nextDueDate;
  await repo.update('recurring', r.id, { nextDueDate: advanceDueDate(previousDue, r) });
  return {
    undo: async () => {
      await repo.update('recurring', r.id, { nextDueDate: previousDue });
    },
  };
}

/** Month-based frequencies offered when entering a movement (custom stays in Scadenze). */
export type QuickFrequency = Exclude<RecurringFrequency, 'custom'>;

/**
 * Saves a movement that is the first occurrence of a new recurrence: the transaction (linked by
 * recurringId) plus a recurrence whose next due date is one period after the movement's date, so
 * the paid occurrence is not proposed again.
 */
export async function createWithRecurrence(
  fields: Omit<Transaction, 'id' | 'createdAt' | 'updatedAt' | 'deleted' | 'recurringId'>,
  frequency: QuickFrequency,
  name: string,
): Promise<Undo> {
  const anchorDay = anchorDayFor(fields.date, frequency);
  const { tx, rec } = await repo.atomically(async () => {
    const rec = await repo.create('recurring', {
      name,
      amountCents: fields.amountCents,
      estimated: false,
      scope: fields.scope,
      categoryId: fields.categoryId,
      accountId: fields.accountId,
      frequency,
      nextDueDate: advanceDueDate(fields.date, { frequency, anchorDay }),
      ...(anchorDay ? { anchorDay } : {}),
      reminderDaysBefore: 3,
      active: true,
    });
    const tx = await repo.create('transactions', { ...fields, recurringId: rec.id });
    return { tx, rec };
  });
  return {
    undo: () =>
      repo.atomically(async () => {
        await repo.softDelete('transactions', tx.id);
        await repo.softDelete('recurring', rec.id);
      }),
  };
}

/**
 * A movement entered from the quick-entry sheet that pays the current occurrence of `r`: saves it
 * linked by recurringId (keeping the user's fields) and moves the recurrence to its next due date.
 */
export async function payOccurrenceWith(
  r: Recurring,
  fields: Omit<Transaction, 'id' | 'createdAt' | 'updatedAt' | 'deleted' | 'recurringId'>,
): Promise<Undo> {
  const previousDue = r.nextDueDate;
  const tx = await repo.atomically(async () => {
    const created = await repo.create('transactions', { ...fields, recurringId: r.id });
    await repo.update('recurring', r.id, { nextDueDate: advanceDueDate(previousDue, r) });
    return created;
  });
  return {
    undo: () =>
      repo.atomically(async () => {
        await repo.softDelete('transactions', tx.id);
        await repo.update('recurring', r.id, { nextDueDate: previousDue });
      }),
  };
}
