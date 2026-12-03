/** Recurring payment operations (atomic, always through repo). */
import { db } from '../../db/db';
import { repo } from '../../db/repo';
import type { ISODate, Recurring, RecurringFrequency, Transaction, TxType } from '../../db/types';
import { advanceDueDate, anchorDayFor, autoPayPlan, autoPayTxId } from '../../lib/recurring';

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

export interface AutoPayResult extends Undo {
  /** One entry per recurrence that got movements, for the toast. */
  recorded: Array<{ name: string; count: number; totalCents: number }>;
}

/**
 * RID: records the movement of every occurrence due by `today` of active direct-debit recurrences
 * (amount, account, scope and category of the recurrence, dated on the due date) and moves each
 * one past today. Reads the recurrences inside the transaction, so two overlapping runs can't
 * record the same occurrence twice; movements have a fixed id per occurrence (`autoPayTxId`) and
 * one that already exists, even deleted by the user, is not written again.
 */
export async function recordAutoPayments(today: ISODate): Promise<AutoPayResult | null> {
  const done = await repo.atomically(async () => {
    const out: Array<{
      r: Recurring;
      txIds: string[];
      count: number;
    }> = [];
    const list = await db.recurring
      .filter((r) => !r.deleted && r.paymentMethod === 'rid')
      .toArray();
    for (const r of list) {
      const plan = autoPayPlan(r, today);
      if (!plan) continue;
      const txIds: string[] = [];
      for (const date of plan.dates) {
        const id = autoPayTxId(r.id, date);
        if (await db.transactions.get(id)) continue;
        await repo.create('transactions', {
          id,
          date,
          type: 'expense',
          amountCents: r.amountCents,
          scope: r.scope,
          categoryId: r.categoryId,
          accountId: r.accountId,
          note: `${r.name} (RID)`,
          tags: [],
          recurringId: r.id,
        });
        txIds.push(id);
      }
      await repo.update('recurring', r.id, { nextDueDate: plan.nextDueDate });
      out.push({ r, txIds, count: txIds.length });
    }
    return out;
  });
  if (done.length === 0) return null;
  return {
    recorded: done
      .filter((d) => d.count > 0)
      .map((d) => ({ name: d.r.name, count: d.count, totalCents: d.count * d.r.amountCents })),
    // Deletes the movements but keeps the due dates moved on: those occurrences count as skipped
    // (e.g. the debit didn't happen). Putting the dates back would only record them again.
    undo: () =>
      repo.atomically(async () => {
        for (const d of done) for (const id of d.txIds) await repo.softDelete('transactions', id);
      }),
  };
}
