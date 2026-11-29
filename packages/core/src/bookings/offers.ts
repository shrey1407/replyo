import { schema, type TenantTx } from '@replyo/db';
import { eq } from 'drizzle-orm';

const { bookingSlotOffers } = schema;

/**
 * Slot labels (docs/BOOKINGS.md §6): find_booking_slots names each slot it shows "S1", "S2"…,
 * and the chat's next message can say "S3" — to the AI and to hold_booking_slot. The labels are
 * kept per chat for 15 minutes, in a small table rather than Redis: the tools already work in
 * the account's database transaction, a hold reads its label in the same transaction that takes
 * the slot, and a label goes with the chat when the person's data is deleted (the row hangs off
 * the conversation). The worker's minute job deletes rows whose labels have all run out.
 *
 * A slot shown again keeps its label (its 15 minutes start again), and new slots continue the
 * numbering, so an "S3" from earlier in the conversation never quietly means another slot.
 */

export const LABEL_MINUTES = 15;
/** At most this many labels live per chat; the oldest go first. */
const MAX_LABELS = 40;
/** Labels stay short: past S99, a chat starts again from S1. */
const MAX_NUMBER = 99;

export type OfferedSlot = schema.OfferedSlot;

const numberOf = (label: string) => Number(/^S(\d+)$/i.exec(label)?.[1] ?? 0);

/** Labels for these slots, saved for the chat; returns them in the same order. */
export async function offerSlots(
  tx: TenantTx,
  input: {
    tenantId: string;
    conversationId: string;
    serviceId: string;
    slots: { startsAt: Date; resourceIds: string[] }[];
    now: Date;
  },
): Promise<string[]> {
  const [row] = await tx
    .select()
    .from(bookingSlotOffers)
    .where(eq(bookingSlotOffers.conversationId, input.conversationId))
    .for('update');
  const expiresAt = new Date(input.now.getTime() + LABEL_MINUTES * 60_000).toISOString();
  let live = (row?.slots ?? []).filter((s) => Date.parse(s.expiresAt) > input.now.getTime());
  let next = Math.max(0, ...live.map((s) => numberOf(s.label))) + 1;
  if (next + input.slots.length - 1 > MAX_NUMBER) {
    live = [];
    next = 1;
  }
  const labels: string[] = [];
  for (const slot of input.slots) {
    const startsAt = slot.startsAt.toISOString();
    const shown = live.find((s) => s.serviceId === input.serviceId && s.startsAt === startsAt);
    if (shown) {
      shown.resourceIds = slot.resourceIds;
      shown.expiresAt = expiresAt;
      labels.push(shown.label);
      continue;
    }
    const label = `S${next}`;
    next += 1;
    live.push({
      label,
      serviceId: input.serviceId,
      startsAt,
      resourceIds: slot.resourceIds,
      expiresAt,
    });
    labels.push(label);
  }
  const kept = live
    .sort((a, b) => Date.parse(a.expiresAt) - Date.parse(b.expiresAt))
    .slice(-MAX_LABELS)
    .sort((a, b) => numberOf(a.label) - numberOf(b.label));
  await tx
    .insert(bookingSlotOffers)
    .values({
      tenantId: input.tenantId,
      conversationId: input.conversationId,
      slots: kept,
      expiresAt: new Date(expiresAt),
    })
    .onConflictDoUpdate({
      target: [bookingSlotOffers.tenantId, bookingSlotOffers.conversationId],
      set: { slots: kept, expiresAt: new Date(expiresAt) },
    });
  return labels;
}

/** The slot a label stood for in this chat, while it is still live. */
export async function offeredSlot(
  tx: TenantTx,
  conversationId: string,
  label: string,
  now: Date,
): Promise<OfferedSlot | undefined> {
  const [row] = await tx
    .select({ slots: bookingSlotOffers.slots })
    .from(bookingSlotOffers)
    .where(eq(bookingSlotOffers.conversationId, conversationId));
  const wanted = label.trim().toUpperCase();
  return row?.slots.find(
    (s) => s.label.toUpperCase() === wanted && Date.parse(s.expiresAt) > now.getTime(),
  );
}
