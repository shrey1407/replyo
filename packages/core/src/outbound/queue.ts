import { schema, type TenantTx } from '@replyo/db';
import type { telegram } from '@replyo/channels';

const { messages } = schema;

export interface QueueReplyInput {
  tenantId: string;
  conversationId: string;
  channelId: string;
  /** Telegram HTML. */
  text: string;
  purpose: 'conversation' | 'notice' | 'compliance' | 'command';
  author?: 'ai' | 'agent' | 'system';
  buttons?: telegram.InlineButton[][];
  threadId?: number;
  sourceEventId?: string;
  /** The pieces of content an AI answer used (ARCHITECTURE §6): shown by the web chat later. */
  sources?: { title: string; url?: string; page?: number }[];
  /** Telegram's keyboard under the typing field: "Share my phone number", or remove it (D-036). */
  replyKeyboard?: telegram.ReplyKeyboard;
  /** The AI said it wasn't sure: twice in a row hands the chat to a person (Phase 5). */
  notSure?: boolean;
  /** Who from the team wrote it (the inbox): shown to the team, never to the customer. */
  agent?: { id: string; name: string };
  /**
   * The AI draft a person's reply started from (the inbox): its ID and how much of it they
   * changed, from 0 (sent as written) to 1 (rewritten). Never the draft's text.
   */
  aiDraft?: { id: string; changed: number };
  /** A limit stopped the AI and this says so: it goes once while the limit lasts. */
  limitNotice?: 'reply_cap' | 'plan_limit';
}

/**
 * The outbox (ARCHITECTURE §4.4): a reply is saved as `queued` in the same transaction as
 * everything that caused it; the send queue delivers it afterwards. Returns the message ID.
 */
export async function queueReply(tx: TenantTx, input: QueueReplyInput): Promise<string> {
  const [row] = await tx
    .insert(messages)
    .values({
      tenantId: input.tenantId,
      conversationId: input.conversationId,
      channelId: input.channelId,
      direction: 'outbound',
      author: input.author ?? 'system',
      purpose: input.purpose,
      kind: 'text',
      text: input.text,
      payload: {
        parse_mode: 'HTML',
        ...(input.buttons ? { buttons: input.buttons } : {}),
        ...(input.threadId !== undefined ? { thread_id: input.threadId } : {}),
        ...(input.sources ? { sources: input.sources } : {}),
        ...(input.replyKeyboard ? { reply_keyboard: input.replyKeyboard } : {}),
        ...(input.notSure ? { not_sure: true } : {}),
        ...(input.agent ? { agent: input.agent } : {}),
        ...(input.aiDraft ? { ai_draft: input.aiDraft } : {}),
        ...(input.limitNotice ? { limit_notice: input.limitNotice } : {}),
      },
      status: 'queued',
      sourceEventId: input.sourceEventId,
    })
    .returning({ id: messages.id });
  return row!.id;
}
