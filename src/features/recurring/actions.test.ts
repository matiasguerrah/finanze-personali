import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import { db } from '../../db/db';
import { repo } from '../../db/repo';
import {
  createWithRecurrence,
  markPaid,
  payOccurrenceWith,
  recordAutoPayments,
  skipOccurrence,
} from './actions';

beforeEach(async () => {
  await Promise.all(db.tables.map((t) => t.clear()));
});

async function rent() {
  return repo.create('recurring', {
    name: 'Affitto',
    amountCents: 75000,
    estimated: false,
    scope: 'personal',
    categoryId: 'cat',
    accountId: 'acc',
    frequency: 'monthly',
    nextDueDate: '2027-01-31',
    anchorDay: 31,
    reminderDaysBefore: 3,
    active: true,
  });
}

describe('markPaid', () => {
  it('creates the linked transaction and advances the due date, undo reverts both', async () => {
    const r = await rent();
    const { undo } = await markPaid(r, {
      type: 'expense',
      amountCents: 76000,
      date: '2027-02-01',
      accountId: 'acc',
      note: 'Affitto',
    });
    const txs = await db.transactions.toArray();
    expect(txs).toHaveLength(1);
    expect(txs[0]).toMatchObject({ recurringId: r.id, amountCents: 76000, scope: 'personal' });
    expect((await db.recurring.get(r.id))!.nextDueDate).toBe('2027-02-28');

    await undo();
    expect((await db.transactions.get(txs[0]!.id))!.deleted).toBe(true);
    expect((await db.recurring.get(r.id))!.nextDueDate).toBe('2027-01-31');
    // Both records are queued for sync.
    expect(await db.outbox.count()).toBe(2);
  });
});

describe('skipOccurrence', () => {
  it('advances without recording a transaction', async () => {
    const r = await rent();
    const { undo } = await skipOccurrence(r);
    expect(await db.transactions.count()).toBe(0);
    expect((await db.recurring.get(r.id))!.nextDueDate).toBe('2027-02-28');
    await undo();
    expect((await db.recurring.get(r.id))!.nextDueDate).toBe('2027-01-31');
  });
});

describe('createWithRecurrence', () => {
  const fields = {
    date: '2027-01-31',
    type: 'expense' as const,
    amountCents: 3000,
    scope: 'personal' as const,
    categoryId: 'cat',
    accountId: 'acc',
    note: '',
    tags: [],
  };

  it('saves the paid occurrence and a recurrence due one period later', async () => {
    const { undo } = await createWithRecurrence(fields, 'monthly', 'Internet');
    const [rec] = await db.recurring.toArray();
    const [tx] = await db.transactions.toArray();
    expect(rec).toMatchObject({
      name: 'Internet',
      amountCents: 3000,
      frequency: 'monthly',
      nextDueDate: '2027-02-28',
      anchorDay: 31,
      active: true,
    });
    expect(tx).toMatchObject({ recurringId: rec!.id, amountCents: 3000 });

    await undo();
    expect((await db.recurring.get(rec!.id))!.deleted).toBe(true);
    expect((await db.transactions.get(tx!.id))!.deleted).toBe(true);
  });

  it('quarterly goes three months ahead', async () => {
    await createWithRecurrence({ ...fields, date: '2027-01-15' }, 'quarterly', 'Acqua');
    expect((await db.recurring.toArray())[0]!.nextDueDate).toBe('2027-04-15');
  });
});

describe('payOccurrenceWith', () => {
  it('saves the movement linked to the recurrence and advances it, undo reverts both', async () => {
    const r = await rent();
    const { undo } = await payOccurrenceWith(r, {
      date: '2027-01-30',
      type: 'expense',
      amountCents: 75000,
      scope: 'personal',
      categoryId: 'cat',
      accountId: 'acc',
      note: 'gennaio',
      tags: ['casa'],
    });
    const [tx] = await db.transactions.toArray();
    expect(tx).toMatchObject({ recurringId: r.id, note: 'gennaio', tags: ['casa'] });
    expect((await db.recurring.get(r.id))!.nextDueDate).toBe('2027-02-28');

    await undo();
    expect((await db.transactions.get(tx!.id))!.deleted).toBe(true);
    expect((await db.recurring.get(r.id))!.nextDueDate).toBe('2027-01-31');
  });
});

describe('recordAutoPayments (RID)', () => {
  async function ridRent() {
    const r = await rent();
    await repo.update('recurring', r.id, { paymentMethod: 'rid' });
    return r;
  }

  it('records every due occurrence on its due date and moves the recurrence past today', async () => {
    const r = await ridRent();
    const result = await recordAutoPayments('2027-03-05');
    expect(result!.recorded).toEqual([{ name: 'Affitto', count: 2, totalCents: 150000 }]);
    const txs = await db.transactions.orderBy('date').toArray();
    expect(txs.map((t) => t.date)).toEqual(['2027-01-31', '2027-02-28']);
    expect(txs[0]).toMatchObject({
      type: 'expense',
      amountCents: 75000,
      accountId: 'acc',
      categoryId: 'cat',
      recurringId: r.id,
    });
    expect((await db.recurring.get(r.id))!.nextDueDate).toBe('2027-03-31');
    // Nothing more to do.
    expect(await recordAutoPayments('2027-03-05')).toBeNull();
  });

  it('leaves manual recurrences and future due dates alone', async () => {
    await rent();
    await ridRent();
    expect(await recordAutoPayments('2027-01-30')).toBeNull();
    expect(await db.transactions.count()).toBe(0);
  });

  it('never records the same occurrence twice, even if it was deleted', async () => {
    const r = await ridRent();
    const first = await recordAutoPayments('2027-01-31');
    await first!.undo();
    expect((await db.transactions.toArray()).every((t) => t.deleted)).toBe(true);
    // The occurrence counts as skipped: the due date stays moved on.
    expect((await db.recurring.get(r.id))!.nextDueDate).toBe('2027-02-28');
    // A stale device moving the date back (or a sync) doesn't resurrect it.
    await repo.update('recurring', r.id, { nextDueDate: '2027-01-31' });
    const again = await recordAutoPayments('2027-01-31');
    expect(again!.recorded).toEqual([]);
    expect(await db.transactions.count()).toBe(1);
  });
});
