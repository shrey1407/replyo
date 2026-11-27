/** Every text the kit shows, in English and Hindi. An app can override any of them. */
export interface Strings {
  openChat: string;
  closeChat: string;
  /** The chat window's accessible name. */
  chatWith: (bot: string) => string;
  inputLabel: string;
  placeholder: string;
  send: string;
  greeting: (bot: string) => string;
  notice: (bot: string) => string;
  privacy: string;
  typing: (bot: string) => string;
  you: string;
  team: string;
  sending: string;
  pending: string;
  failed: string;
  retry: string;
  offline: string;
  reconnecting: string;
  loadOlder: string;
  sources: string;
  page: (page: number) => string;
  botCheck: string;
  error: string;
  /** The bot is paused (or not live yet): calm, not an error. */
  unavailable: string;
  newMessages: (count: number) => string;
  helpful: string;
  notHelpful: string;
}

export const en: Strings = {
  openChat: 'Open chat',
  closeChat: 'Close chat',
  chatWith: (bot) => `Chat with ${bot}`,
  inputLabel: 'Your message',
  placeholder: 'Type a message…',
  send: 'Send',
  greeting: (bot) => `Hi! I'm the assistant for ${bot}. How can I help?`,
  notice: (bot) => `You're chatting with ${bot}'s AI assistant. This chat is kept to help you.`,
  privacy: 'Privacy notice',
  typing: (bot) => `${bot} is typing…`,
  you: 'You',
  team: 'Team',
  sending: 'Sending…',
  pending: 'Waiting for a connection…',
  failed: 'Not sent.',
  retry: 'Retry',
  offline: "You're offline. Messages will be sent when you're back.",
  reconnecting: 'Reconnecting…',
  loadOlder: 'Earlier messages',
  sources: 'Sources',
  page: (page) => `p. ${page}`,
  botCheck: 'Please confirm you are a person to start chatting.',
  error: 'Something went wrong. Please try again later.',
  unavailable: "This chat isn't available right now.",
  newMessages: (count) => (count === 1 ? '1 new message' : `${count} new messages`),
  helpful: 'Helpful',
  notHelpful: 'Not helpful',
};

export const hi: Strings = {
  openChat: 'चैट खोलें',
  closeChat: 'चैट बंद करें',
  chatWith: (bot) => `${bot} से चैट`,
  inputLabel: 'आपका संदेश',
  placeholder: 'संदेश लिखें…',
  send: 'भेजें',
  greeting: (bot) => `नमस्ते! मैं ${bot} का सहायक हूँ। मैं आपकी क्या मदद कर सकता हूँ?`,
  notice: (bot) => `आप ${bot} के AI सहायक से बात कर रहे हैं। आपकी मदद के लिए यह चैट रखी जाती है।`,
  privacy: 'गोपनीयता सूचना',
  typing: (bot) => `${bot} लिख रहा है…`,
  you: 'आप',
  team: 'टीम',
  sending: 'भेजा जा रहा है…',
  pending: 'कनेक्शन का इंतज़ार…',
  failed: 'नहीं भेजा गया।',
  retry: 'फिर से भेजें',
  offline: 'आप ऑफ़लाइन हैं। वापस ऑनलाइन होते ही संदेश भेज दिए जाएँगे।',
  reconnecting: 'फिर से जोड़ा जा रहा है…',
  loadOlder: 'पहले के संदेश',
  sources: 'स्रोत',
  page: (page) => `पृ. ${page}`,
  botCheck: 'चैट शुरू करने के लिए कृपया पुष्टि करें कि आप इंसान हैं।',
  error: 'कुछ गड़बड़ हो गई। कृपया थोड़ी देर बाद फिर कोशिश करें।',
  unavailable: 'यह चैट अभी उपलब्ध नहीं है।',
  newMessages: (count) => `${count} नए संदेश`,
  helpful: 'मददगार',
  notHelpful: 'मददगार नहीं',
};

/** The strings for a locale ("hi", "hi-IN" → Hindi; anything else → English), with overrides. */
export function stringsFor(locale: string | undefined, overrides: Partial<Strings> = {}): Strings {
  const base = locale?.toLowerCase().startsWith('hi') ? hi : en;
  return { ...base, ...overrides };
}
