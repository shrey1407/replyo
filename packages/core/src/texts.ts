import { telegram } from '@replyo/channels';

const { html } = telegram;

/**
 * Fixed customer-facing texts, in English and Hindi, as Telegram HTML. Every value we
 * didn't write (business names, links) goes through `html`, which escapes it (EC-N27).
 */

export type Lang = 'en' | 'hi';

/** The app's language setting picks the language until the AI can mirror the customer (M2). */
export const languageOf = (code?: string | null): Lang =>
  code?.toLowerCase().startsWith('hi') ? 'hi' : 'en';

/** Bump when the notice's meaning changes: consent is recorded against a version (D-037). */
export const CONSENT_NOTICE_VERSION = 1;

interface NoticeFacts {
  business: string;
  privacyUrl: string;
  retentionMonths: number;
  /** Only bots with the handoff skill promise a person (D-050). */
  handoff: boolean;
}

/** The notice's second paragraph: what answers, and whether a person can step in. */
function whoAnswers(lang: Lang, f: NoticeFacts): string {
  if (lang === 'hi') {
    return f.handoff
      ? html`मैं आपके सवालों के जवाब देने के लिए AI का इस्तेमाल करता हूँ, और ${f.business} की टीम का कोई व्यक्ति कभी भी बातचीत संभाल सकता है।`
      : html`मैं ${f.business} की जानकारी से आपके सवालों के जवाब देने के लिए AI का इस्तेमाल करता हूँ।`;
  }
  return f.handoff
    ? html`I use AI to answer your questions, and a person from ${f.business} can take over at any time.`
    : html`I use AI to answer your questions from ${f.business}'s own information.`;
}

export function consentNotice(lang: Lang, f: NoticeFacts): string {
  if (lang === 'hi') {
    return [
      html`<b>नमस्ते! मैं ${f.business} का सहायक हूँ।</b>`,
      whoAnswers(lang, f),
      html`आपकी मदद के लिए यह चैट ${f.retentionMonths} महीने तक रखी जाती है। गोपनीयता सूचना: ${f.privacyUrl}`,
      'सहायक से बात करने के लिए <b>सहमत हूँ</b> दबाएँ। स्वचालित जवाब बंद करने के लिए कभी भी /stop भेजें।',
    ].join('\n\n');
  }
  return [
    html`<b>Hi! I'm the assistant for ${f.business}.</b>`,
    whoAnswers(lang, f),
    html`This chat is kept for up to ${f.retentionMonths} months to help you. Privacy notice: ${f.privacyUrl}`,
    'Tap <b>Agree &amp; continue</b> to chat with the assistant. Send /stop at any time to turn off automated replies.',
  ].join('\n\n');
}

/** Button labels are plain text, not HTML. */
export const noticeButtons = (lang: Lang) =>
  lang === 'hi'
    ? { agree: 'सहमत हूँ', person: 'किसी व्यक्ति से बात करें' }
    : { agree: 'Agree & continue', person: 'Talk to a person' };

type Template = (lang: Lang, business: string) => string;

export const consentThanks: Template = (lang, business) =>
  lang === 'hi'
    ? html`धन्यवाद! ${business} के बारे में कुछ भी पूछें।`
    : html`Thanks! Ask me anything about ${business}.`;

export const welcomeBack: Template = (lang) =>
  lang === 'hi' ? 'फिर से स्वागत है! मैं आपकी क्या मदद करूँ?' : 'Welcome back! How can I help?';

export const helpText = (lang: Lang, business: string, handoff: boolean) =>
  (lang === 'hi'
    ? [
        html`मैं ${business} का सहायक हूँ। अपना सवाल लिखें, या:`,
        handoff ? '/human — किसी व्यक्ति से बात करें' : '',
        '/privacy — गोपनीयता सूचना',
        '/stop — स्वचालित जवाब बंद करें',
      ]
    : [
        html`I'm the assistant for ${business}. Ask me a question, or use:`,
        handoff ? '/human — talk to a person' : '',
        '/privacy — privacy notice',
        '/stop — turn off automated replies',
      ]
  )
    .filter(Boolean)
    .join('\n');

/** Asked for a person, but the bot has no handoff skill: say so, and share the owner's contact. */
export const noHandoffText = (lang: Lang, business: string, contact: string | null) => {
  if (lang === 'hi') {
    const base = 'मैं एक स्वचालित सहायक हूँ, इसलिए यहाँ आपको किसी व्यक्ति से नहीं जोड़ सकता।';
    return contact ? `${base} ${html`${business} से संपर्क करें: ${contact}`}` : base;
  }
  const base = "I'm an automated assistant, so I can't connect you to a person here.";
  return contact ? `${base} ${html`You can reach ${business} at ${contact}.`}` : base;
};

/**
 * Someone may be in danger (D-120). Code's own words, never the AI's: a handover or a "no person
 * here" text used to replace the AI's reply, and its "call 112" line went with it. 112 is
 * India's emergency number; 108 its ambulance.
 */
export const emergencyLine = (lang: Lang): string =>
  lang === 'hi'
    ? 'यह आपात स्थिति लगती है। कृपया अभी 112 पर कॉल करें (एम्बुलेंस के लिए 108)।'
    : 'This sounds like an emergency. Please call 112 now (108 for an ambulance).';

/** The emergency line first, then whatever the bot was going to send (D-120). */
export const emergencyFirst = (lang: Lang, text: string): string =>
  [emergencyLine(lang), text.trim()].filter(Boolean).join('\n\n');

/** What the team sees on a handover the AI flagged as an emergency (English, like every note). */
export const EMERGENCY_NOTE = 'Possible emergency: the customer was told to call 112.';

export const handoffText: Template = (lang, business) =>
  lang === 'hi'
    ? html`ठीक है — ${business} से कोई व्यक्ति यहीं जवाब देगा।`
    : html`Okay — a person from ${business} will reply here.`;

export const privacyText = (lang: Lang, business: string, url: string) =>
  lang === 'hi'
    ? html`${business} की गोपनीयता सूचना: ${url}`
    : html`Privacy notice for ${business}: ${url}`;

export const stoppedText = (
  lang: Lang,
  business: string,
  channel: 'telegram' | 'whatsapp' = 'telegram',
) => {
  // Telegram has commands; on WhatsApp, START is a keyword.
  const start = channel === 'telegram' ? '/start' : 'START';
  return lang === 'hi'
    ? html`अब आपको ${business} से स्वचालित जवाब नहीं मिलेंगे। इन्हें फिर से चालू करने के लिए ${start} भेजें।`
    : html`You won't get automated replies from ${business} any more. Send ${start} to turn them back on.`;
};

/** WhatsApp's first-contact notice: no Agree button (notice only, PLAN §13 question 7). */
export function whatsappNotice(lang: Lang, f: NoticeFacts): string {
  if (lang === 'hi') {
    return [
      html`<b>नमस्ते! मैं ${f.business} का सहायक हूँ।</b>`,
      whoAnswers(lang, f),
      html`आपकी मदद के लिए यह चैट ${f.retentionMonths} महीने तक रखी जाती है। गोपनीयता सूचना: ${f.privacyUrl}`,
      'स्वचालित जवाब बंद करने के लिए कभी भी STOP भेजें।',
    ].join('\n\n');
  }
  return [
    html`<b>Hi! I'm the assistant for ${f.business}.</b>`,
    whoAnswers(lang, f),
    html`This chat is kept for up to ${f.retentionMonths} months to help you. Privacy notice: ${f.privacyUrl}`,
    'Send STOP at any time to turn off automated replies.',
  ].join('\n\n');
}

/**
 * When the AI can't answer, for a bot with no person behind it (D-050): no promise anyone will
 * reply (a bot with handoff hands the chat over instead, §4.8). "Ask again soon" only when it
 * may well work by then: not after the day's budget or the month's replies are used up.
 */
export const aiUnavailableNoHandoff = (
  lang: Lang,
  business: string,
  contact: string | null,
  askAgainSoon = true,
) => {
  if (lang === 'hi') {
    const base = `माफ़ कीजिए, मैं अभी जवाब नहीं दे पा रहा हूँ।${askAgainSoon ? ' कृपया थोड़ी देर बाद फिर पूछें।' : ''}`;
    return contact ? `${base} ${html`${business} से संपर्क करें: ${contact}`}` : base;
  }
  const base = `Sorry, I can't answer right now.${askAgainSoon ? ' Please ask again in a little while.' : ''}`;
  return contact ? `${base} ${html`You can also reach ${business} at ${contact}.`}` : base;
};

/** Before the link to the page an answer came from (ARCHITECTURE §6, post-processing). */
export const moreLinkLabel = (lang: Lang) => (lang === 'hi' ? 'और जानकारी:' : 'More:');

/** Voice notes, photos and files: the AI can't read them yet (D-028). */
export const mediaFallback: Template = (lang) =>
  lang === 'hi'
    ? 'धन्यवाद! मैं अभी फ़ोटो, फ़ाइलें या वॉइस नोट नहीं देख सकता — कृपया अपना सवाल लिखकर भेजें।'
    : "Thanks! I can't open photos, files or voice notes yet — please type your question.";

export const privateChatsOnly = (botUsername: string) =>
  html`I only work in private chats. Message me directly: @${botUsername}`;

export const BUTTON_EXPIRED = 'This button has expired.';

/** Bot menu commands (setMyCommands), per language; `/human` only for bots with handoff. */
export const botCommands = (lang: Lang, handoff: boolean) =>
  BOT_COMMANDS[lang].filter((c) => handoff || c.command !== 'human');

/** Bot menu commands (setMyCommands), per language (ARCHITECTURE §18.5). */
export const BOT_COMMANDS: Record<Lang, { command: string; description: string }[]> = {
  en: [
    { command: 'start', description: 'Start, and see the privacy notice' },
    { command: 'help', description: 'What I can do' },
    { command: 'human', description: 'Talk to a person' },
    { command: 'privacy', description: 'Privacy notice' },
    { command: 'stop', description: 'Turn off automated replies' },
    { command: 'delete_my_data', description: 'Delete my data' },
  ],
  hi: [
    { command: 'start', description: 'शुरू करें और गोपनीयता सूचना देखें' },
    { command: 'help', description: 'मैं क्या कर सकता हूँ' },
    { command: 'human', description: 'किसी व्यक्ति से बात करें' },
    { command: 'privacy', description: 'गोपनीयता सूचना' },
    { command: 'stop', description: 'स्वचालित जवाब बंद करें' },
    { command: 'delete_my_data', description: 'मेरा डेटा हटाएँ' },
  ],
};

/** The bot's profile text (plain text, not HTML). */
export const botDescription = (business: string, privacyUrl: string, handoff = true) => ({
  long: (handoff
    ? `AI assistant for ${business}. A person from the team can take over at any time. Privacy: ${privacyUrl}`
    : `AI assistant for ${business}. Privacy: ${privacyUrl}`
  ).slice(0, 512),
  short: (handoff
    ? `AI assistant for ${business} — a person can take over.`
    : `AI assistant for ${business}.`
  ).slice(0, 120),
});

// ---- Deleting a person's data (Phase 4, SECURITY.md §7.3, EC-J04) ----

/** Telegram: asked with two buttons, which work once and for 30 minutes. */
export const eraseQuestion: Template = (lang, business) =>
  lang === 'hi'
    ? html`क्या ${business} के पास मौजूद आपका सारा डेटा हटा दें? आपके संदेश और जानकारी हट जाएँगे, और यह वापस नहीं हो सकता।`
    : html`Delete all your data with ${business}? Your messages and details will be removed, and this can't be undone.`;

/** Button labels are plain text, not HTML. */
export const eraseButtons = (lang: Lang) =>
  lang === 'hi'
    ? { erase: 'सब कुछ हटाएँ', keep: 'रद्द करें' }
    : { erase: 'Delete everything', keep: 'Cancel' };

/** WhatsApp (no buttons here): a reply word confirms, within 30 minutes. */
export const eraseQuestionByKeyword: Template = (lang, business) =>
  lang === 'hi'
    ? html`${business} के पास मौजूद आपका सारा डेटा हटाने के लिए 30 मिनट के अंदर DELETE EVERYTHING लिखकर भेजें। आपके संदेश और जानकारी हट जाएँगे, और यह वापस नहीं हो सकता। कुछ और भेजने पर आपका डेटा बना रहेगा।`
    : html`To delete all your data with ${business}, reply DELETE EVERYTHING within 30 minutes. Your messages and details will be removed, and this can't be undone. Anything else keeps your data.`;

/** The last message about it (EC-O03: and other apps' chats with the same verified phone). */
export const eraseScheduled = (lang: Lang, business: string, alsoOtherChats: boolean) => {
  if (lang === 'hi') {
    const base = 'आपका डेटा जल्द ही हटा दिया जाएगा। इस बारे में यह हमारा आख़िरी संदेश है।';
    return alsoOtherChats
      ? `${base} ${html`उसी फ़ोन नंबर से ${business} के साथ आपकी दूसरी चैट भी हटाई जाएँगी।`}`
      : base;
  }
  const base = 'Your data will be deleted shortly. This is our last message about it.';
  return alsoOtherChats
    ? `${base} ${html`Your chats with ${business} on other apps with the same phone number are deleted too.`}`
    : base;
};

export const eraseCancelled = (lang: Lang) =>
  lang === 'hi' ? 'ठीक है, कुछ भी नहीं हटाया गया।' : 'Okay, nothing was deleted.';

// ---- Phase 5: skills ----

/** Telegram's "Share my phone number" button (plain text, not HTML). */
export const sharePhoneButton = (lang: Lang) =>
  lang === 'hi' ? 'मेरा फ़ोन नंबर शेयर करें' : 'Share my phone number';

/** Before an order lookup on Telegram (D-036): one tap on Telegram's own button. */
export const sharePhoneAsk = (lang: Lang, business: string) =>
  lang === 'hi'
    ? html`आपके ऑर्डर ढूँढने के लिए मुझे आपका फ़ोन नंबर पक्का करना होगा। नीचे “मेरा फ़ोन नंबर शेयर करें” दबाएँ: Telegram आपके अकाउंट से जुड़ा नंबर भेजता है। ${business} इसे सिर्फ़ आपके ऑर्डर ढूँढने के लिए इस्तेमाल करेगा।`
    : html`To find your orders, I need to confirm your phone number. Tap “Share my phone number” below: Telegram sends the number linked to your account. ${business} uses it only to find your orders.`;

/** A contact card that isn't the sender's own never counts (EC-N24). */
export const sharePhoneNotOwn = (lang: Lang) =>
  lang === 'hi'
    ? 'यह आपका अपना नंबर नहीं है। अपना नंबर शेयर करने के लिए नीचे दिया बटन दबाएँ।'
    : "That isn't your own number. To share yours, tap the button below.";

/** On the web without a login, orders need the owner's site to vouch for the customer (D-052). */
export const loginForOrders = (lang: Lang, business: string) =>
  lang === 'hi'
    ? html`अपने ऑर्डर देखने के लिए कृपया ${business} की वेबसाइट पर लॉग इन करें, या WhatsApp पर बात जारी रखें।`
    : html`To see your orders, please log in on ${business}'s website, or continue on WhatsApp.`;

/** Handing over while the team is in (opening hours set and open now). */
export const handoffOpen: Template = (lang, business) =>
  lang === 'hi'
    ? html`आपको ${business} की टीम के किसी व्यक्ति से जोड़ रहा हूँ। वे जल्द ही यहीं जवाब देंगे।`
    : html`Connecting you to a person from ${business}. They'll reply here soon.`;

/** Handing over while the team is out: when they're back, e.g. "tomorrow at 10:00". */
export const handoffClosed = (lang: Lang, business: string, when: string) =>
  lang === 'hi'
    ? html`${business} की टीम अभी उपलब्ध नहीं है। टीम का कोई व्यक्ति ${when} यहीं जवाब देगा।`
    : html`The ${business} team is away right now. A person will reply here ${when}.`;

const HINDI_DAYS = ['सोमवार', 'मंगलवार', 'बुधवार', 'गुरुवार', 'शुक्रवार', 'शनिवार', 'रविवार'];
const ENGLISH_DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

/** "today at 10:00", "tomorrow at 10:00", "on Monday at 10:00" (and in Hindi). */
export function whenBack(lang: Lang, dayOffset: number, weekday: number, time: string): string {
  if (lang === 'hi') {
    const day = dayOffset === 0 ? 'आज' : dayOffset === 1 ? 'कल' : HINDI_DAYS[weekday];
    return `${day} ${time} बजे`;
  }
  const day =
    dayOffset === 0 ? 'today' : dayOffset === 1 ? 'tomorrow' : `on ${ENGLISH_DAYS[weekday]}`;
  return `${day} at ${time}`;
}

/** Bump when the lead consent line's meaning changes: leads record the version they saw. */
export const LEAD_CONSENT_VERSION = 1;

/** Added by code under every request for a lead's details, never written by the AI (D-087). */
export const leadConsentLine = (lang: Lang, business: string) =>
  lang === 'hi'
    ? html`आपका नाम और नंबर सिर्फ़ ${business} के साथ साझा होगा, ताकि वे इस बारे में आपसे संपर्क कर सकें। न चाहें तो “नहीं” लिखें।`
    : html`Your name and number will be shared only with ${business}, so they can contact you about this. Reply “no” if you'd rather not.`;

/** When the AI asked for a lead's details without words of its own. */
export const leadAsk: Template = (lang, business) =>
  lang === 'hi'
    ? html`क्या मैं आपका नाम और फ़ोन नंबर ले सकता हूँ, ताकि ${business} आपसे संपर्क कर सके?`
    : html`Could I take your name and phone number, so ${business} can get back to you?`;

// ---- Bookings (docs/BOOKINGS.md §6) ----

/**
 * What a booking text says about the booking. Times and prices are code's, worked out from the
 * booking itself (core/bookings): the AI never writes them.
 */
export interface BookingFacts {
  business: string;
  /** "BK-7KQ2". */
  reference: string;
  service: string;
  /** "Sat 30 Nov, 6–7 pm", already in the person's language (core/bookings/time.ts). */
  when: string;
  resource: string;
  /** "₹1,200"; none for a free service, which then has no price line. */
  price?: string;
  /** Who it is for. */
  name?: string;
  /** A phone they typed (not one the app vouched for): shown so they can check it. */
  phone?: string;
}

/** Under the AI's words once a slot is held: the summary the person says yes to. */
export function bookingHeld(lang: Lang, f: BookingFacts, minutes: number): string {
  const who = [f.name, f.phone].filter(Boolean).join(' · ');
  if (lang === 'hi') {
    return [
      html`<b>${f.service}</b>`,
      html`${f.when} · ${f.resource}`,
      f.price ? html`${f.price}` : '',
      who ? html`नाम: ${who}` : '',
      html`संदर्भ: ${f.reference}`,
      html`पक्का करने के लिए YES लिखें (यह स्लॉट ${minutes} मिनट तक आपके लिए रुका है)।`,
    ]
      .filter(Boolean)
      .join('\n');
  }
  return [
    html`<b>${f.service}</b>`,
    html`${f.when} · ${f.resource}`,
    f.price ? html`${f.price}` : '',
    who ? html`For: ${who}` : '',
    html`Ref: ${f.reference}`,
    html`Reply YES to confirm (held for ${minutes} minutes).`,
  ]
    .filter(Boolean)
    .join('\n');
}

/** Booked (or moved). `changeUntil`: until when they can cancel or move it here. */
export function bookingConfirmed(
  lang: Lang,
  f: BookingFacts,
  options: { moved?: boolean; changeUntil?: string } = {},
): string {
  if (lang === 'hi') {
    const done = options.moved ? 'बुकिंग बदल दी गई!' : 'बुकिंग पक्की!';
    return [
      html`<b>${done}</b> ${f.service}, ${f.when} · ${f.resource}। संदर्भ: ${f.reference}`,
      options.changeUntil
        ? html`${options.changeUntil} तक आप इसे यहीं रद्द कर सकते हैं या बदल सकते हैं।`
        : '',
    ]
      .filter(Boolean)
      .join('\n');
  }
  const done = options.moved ? 'Moved!' : 'Booked!';
  return [
    html`<b>${done}</b> ${f.service}, ${f.when} · ${f.resource}. Ref: ${f.reference}`,
    options.changeUntil ? html`You can cancel or move it here until ${options.changeUntil}.` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

/** Confirmed by the customer, now waiting for the business to approve it. */
export function bookingPending(lang: Lang, f: BookingFacts, options: { moved?: boolean } = {}) {
  if (lang === 'hi') {
    const sent = options.moved ? 'बदलाव का अनुरोध भेज दिया गया।' : 'अनुरोध भेज दिया गया।';
    return html`<b>${sent}</b> ${f.service}, ${f.when} · ${f.resource}। ${f.business} इसे यहीं पक्का करेगा। संदर्भ: ${f.reference}`;
  }
  const sent = options.moved ? 'Change requested.' : 'Request sent.';
  return html`<b>${sent}</b> ${f.service}, ${f.when} · ${f.resource}. ${f.business} will confirm it here. Ref: ${f.reference}`;
}

/** The business approved a booking that was waiting. */
export const bookingApproved = (lang: Lang, f: BookingFacts) =>
  lang === 'hi'
    ? html`<b>पक्का!</b> ${f.business} ने आपकी बुकिंग ${f.reference} स्वीकार कर ली: ${f.service}, ${f.when} · ${f.resource}।`
    : html`<b>Confirmed!</b> ${f.business} accepted your booking ${f.reference}: ${f.service}, ${f.when} · ${f.resource}.`;

/** The business turned a waiting booking down (or didn't answer in time). */
export const bookingDeclined = (lang: Lang, f: BookingFacts) =>
  lang === 'hi'
    ? html`माफ़ कीजिए, ${f.business} आपका बुकिंग अनुरोध ${f.reference} (${f.service}, ${f.when}) स्वीकार नहीं कर सका। आप यहीं कोई और समय पूछ सकते हैं।`
    : html`Sorry, ${f.business} couldn't accept your booking request ${f.reference} (${f.service}, ${f.when}). You can ask for another time here.`;

/** The business cancelled a booking; the team's reason, if they gave one, in one line. */
export function bookingCancelledByBusiness(lang: Lang, f: BookingFacts, reason?: string): string {
  const why = reason
    ?.replace(/\s+/g, ' ')
    .replace(/[\s.!?।]+$/u, '')
    .trim();
  if (lang === 'hi') {
    return [
      html`${f.business} को आपकी बुकिंग ${f.reference} (${f.service}, ${f.when}) रद्द करनी पड़ी।`,
      why ? html`कारण: ${why}।` : '',
      'असुविधा के लिए माफ़ी। आप यहीं कोई और समय पूछ सकते हैं।',
    ]
      .filter(Boolean)
      .join(' ');
  }
  return [
    html`${f.business} had to cancel your booking ${f.reference} (${f.service}, ${f.when}).`,
    why ? html`Reason: ${why}.` : '',
    'Sorry about that. You can ask for another time here.',
  ]
    .filter(Boolean)
    .join(' ');
}
