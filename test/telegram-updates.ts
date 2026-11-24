/** Builders for Telegram updates, shaped like the real Bot API's. */

export interface Person {
  userId: number;
  firstName?: string;
  languageCode?: string;
  isBot?: boolean;
}

let nextMessageId = 1;
let nextCallbackId = 1;

const user = (p: Person) => ({
  id: p.userId,
  is_bot: p.isBot ?? false,
  first_name: p.firstName ?? 'Asha',
  ...(p.languageCode ? { language_code: p.languageCode } : {}),
});

/** A private-chat text message; a leading /command gets its bot_command entity. */
export function textUpdate(text: string, person: Person = { userId: 555_000_001 }) {
  const command = text.startsWith('/') ? text.split(' ')[0]! : undefined;
  return {
    message: {
      message_id: nextMessageId++,
      date: Math.floor(Date.now() / 1000),
      chat: { id: person.userId, type: 'private' },
      from: user(person),
      text,
      ...(command
        ? { entities: [{ type: 'bot_command', offset: 0, length: command.length }] }
        : {}),
    },
  };
}

/** A tap on an inline button carrying `data`. */
export function buttonTap(data: string, person: Person = { userId: 555_000_001 }) {
  return {
    callback_query: {
      id: `cb-${nextCallbackId++}`,
      from: user(person),
      message: { message_id: 1, date: 1, chat: { id: person.userId, type: 'private' } },
      data,
    },
  };
}

/** The customer blocks (kicked) or unblocks (member) the bot. */
export function blockUpdate(status: 'kicked' | 'member', person: Person = { userId: 555_000_001 }) {
  return {
    my_chat_member: {
      chat: { id: person.userId, type: 'private' },
      from: user(person),
      date: 1,
      old_chat_member: { status: status === 'kicked' ? 'member' : 'kicked' },
      new_chat_member: { status },
    },
  };
}

/** Someone adds the bot to a group. */
export function addedToGroupUpdate(groupId = -100_123, person: Person = { userId: 555_000_001 }) {
  return {
    my_chat_member: {
      chat: { id: groupId, type: 'supergroup' },
      from: user(person),
      date: 1,
      old_chat_member: { status: 'left' },
      new_chat_member: { status: 'member' },
    },
  };
}

/** Inline buttons of a recorded sendMessage call. */
export function buttonsOf(call: { params: Record<string, unknown> } | undefined): string[] {
  const markup = call?.params.reply_markup as
    { inline_keyboard?: { callback_data: string }[][] } | undefined;
  return (markup?.inline_keyboard ?? []).flat().map((b) => b.callback_data);
}
