import '../styles/help.css';
import {
  ArrowRight,
  BookOpen,
  FileText,
  Globe,
  Link2,
  MessageCircle,
  Rocket,
  Search,
  Send,
  Share2,
  Sparkles,
  type LucideIcon,
} from 'lucide-react';
import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { ASSISTANT_SHORTCUT } from '../assistant';
import { PageHeader } from '../ui';

/**
 * A short guide for someone new: the first bot from start to finish, where customers can chat,
 * how an answer is made, what each page is for, the words the dashboard uses, and fixes for the
 * usual surprises. Plain text only, so it stays easy to keep up to date.
 */

const SECTIONS = [
  { id: 'first-bot', label: 'Your first bot' },
  { id: 'channels', label: 'Where people chat' },
  { id: 'how-it-works', label: 'How answers are made' },
  { id: 'pages', label: 'Every page' },
  { id: 'words', label: 'Words you’ll see' },
  { id: 'troubleshooting', label: 'Something not working?' },
];

const FIRST_BOT: { icon: LucideIcon; title: string; text: ReactNode }[] = [
  {
    icon: Sparkles,
    title: 'Make a bot',
    text: (
      <>
        On <Link to="/">Bots</Link>, press <strong>New bot</strong> and pick a type. A{' '}
        <strong>Q&amp;A bot</strong> is the easiest start; <strong>Customer care</strong> can also
        hand a chat to you; <strong>Lead capture</strong> also collects names and numbers.
      </>
    ),
  },
  {
    icon: FileText,
    title: 'Give it something to answer from',
    text: (
      <>
        On the bot's <strong>Content</strong> tab, add text, a file (PDF or Word), a few
        question-and-answer pairs, or a web page. Wait until each one says <strong>Ready</strong>.
        The bot only answers from what you add here.
      </>
    ),
  },
  {
    icon: Search,
    title: 'Try it',
    text: (
      <>
        On <strong>Publish</strong>, ask it questions in the <strong>Test chat</strong>, the way a
        customer would. Only your team can see this chat.
      </>
    ),
  },
  {
    icon: Rocket,
    title: 'Put it live',
    text: (
      <>
        Press <strong>Go live</strong> on Publish. Until then customers can open the chat, but they
        get no answers.
      </>
    ),
  },
  {
    icon: Share2,
    title: 'Share it',
    text: (
      <>
        Send people its link, add it to your website in three steps, or connect Telegram — all on
        Publish. Each bot page shows your next step at the top until this is done.
      </>
    ),
  },
];

const CHANNELS: { icon: LucideIcon; title: string; setup: string; text: string }[] = [
  {
    icon: Link2,
    title: 'Its own link',
    setup: 'No setup',
    text: 'Every live bot has a chat page and a QR code. Share the link on Instagram, in a message, or print the QR code.',
  },
  {
    icon: Globe,
    title: 'Your website',
    setup: 'Three steps',
    text: 'Add your site’s address, copy one line of code, and paste it into your site. A chat button appears in the corner of every page.',
  },
  {
    icon: Send,
    title: 'Telegram',
    setup: 'Two minutes',
    text: 'Make a bot with @BotFather in Telegram, paste its token on Publish, and people can message it there.',
  },
  {
    icon: MessageCircle,
    title: 'WhatsApp',
    setup: 'Needs Meta',
    text: 'Your own WhatsApp Business number through your own Meta app. It needs a verified business, so most people start with the others.',
  },
];

const HOW_IT_WORKS = [
  'A customer asks a question — on the link, your website, Telegram or WhatsApp.',
  'Replyo saves it and, a couple of seconds later (so quick messages are read together), the AI reads it.',
  'It finds the closest pieces of that bot’s content — never another account’s.',
  'The AI writes the answer only from those pieces, in the customer’s language. If the answer isn’t there, it says so, and a Customer care bot can hand the chat to your team.',
  'If someone may be in danger (fainted, chest pain, can’t breathe), every bot first sends Replyo’s own line: “Please call 112 now (108 for an ambulance)”. A Customer care bot also hands the chat to your team.',
  'The reply appears straight away, and the chat shows up in Conversations for you to read.',
];

const PAGES: { to: string; name: string; text: string }[] = [
  {
    to: '/',
    name: 'Bots',
    text: 'Your bots. Open one to add content, change settings and publish it.',
  },
  {
    to: '/inbox',
    name: 'Inbox',
    text: 'Chats waiting for a person. Take one, reply, then resolve it or hand it back to the AI.',
  },
  { to: '/conversations', name: 'Conversations', text: 'Every chat, searchable, read-only.' },
  {
    to: '/leads',
    name: 'Leads',
    text: 'People who left their name and number. Download them as a spreadsheet.',
  },
  {
    to: '/bookings',
    name: 'Bookings',
    text: 'Each day’s bookings by resource. Add phone bookings, block time, approve, cancel or mark a no-show.',
  },
  {
    to: '/insights',
    name: 'Insights',
    text: 'How the bots are doing: chats, answers, hand-overs, top questions.',
  },
  {
    to: '/costs',
    name: 'Costs',
    text: 'What the AI costs, per day and per bot, and each bot’s daily limit.',
  },
  { to: '/team', name: 'Team', text: 'Invite people as owners, admins or agents.' },
  {
    to: '/billing',
    name: 'Billing',
    text: 'Your plan and its limits. Demo prices; no real money moves.',
  },
  { to: '/audit', name: 'Audit log', text: 'Who changed what, and when.' },
  {
    to: '/account',
    name: 'Account',
    text: 'Name, time zone, password, two-step sign-in, download everything, or delete the account.',
  },
];

const WORDS: { word: string; meaning: string }[] = [
  {
    word: 'Bot type',
    meaning:
      'A starting point (Q&A, Customer care, Lead capture, Start from scratch). You can change it later.',
  },
  {
    word: 'Content',
    meaning:
      'What the bot answers from: text, files, Q&A pairs and web pages. Each is split into small pieces it can search.',
  },
  {
    word: 'Test chat',
    meaning: 'A private chat for your team, to try the bot before and after it goes live.',
  },
  {
    word: 'Live, Draft, Paused',
    meaning:
      'Live answers everyone. Draft is not live yet. Paused stops answering but keeps every chat.',
  },
  {
    word: 'Handle',
    meaning:
      'The name in the bot’s link and QR code. It can change while the bot is a draft only your team has tried; once it has been live or connected it stays, so links people have keep working.',
  },
  {
    word: 'Hand-over',
    meaning:
      'The bot passes a chat to a person; it then waits in the Inbox until someone takes it.',
  },
  {
    word: 'Gap list',
    meaning: 'Questions the bot could not answer. Add content for them and it will next time.',
  },
  { word: 'Lead', meaning: 'Someone who agreed to share their name and number with you.' },
  {
    word: 'Allowed websites',
    meaning: 'The only sites the chat button will appear on, so nobody can put your bot on theirs.',
  },
  {
    word: 'Your code',
    meaning:
      'The one line you paste into your website to add the chat button. Safe to show: it only works on your allowed websites.',
  },
  {
    word: 'Daily budget',
    meaning:
      'The most a bot’s AI may cost in a day. When it is used up, the bot rests until tomorrow.',
  },
];

const PROBLEMS: { q: string; a: ReactNode }[] = [
  {
    q: 'The bot says it doesn’t know',
    a: 'It only answers from its content. Add the missing facts on the Content tab, and check the Gap list for other questions it couldn’t answer.',
  },
  {
    q: 'I changed my website. Does the bot know?',
    a: 'Yes, within a week: every Sunday morning Replyo reads each website again, and only the text that changed costs anything. To update it now, press "Read again" on the Content tab. If a page now says "not found", the bot stops using it, the account’s owners get one email, and the Content tab lists it under the pages gone.',
  },
  {
    q: 'Every answer starts with "(mock AI)"',
    a: 'No AI key is set yet, so a free stand-in answers. Run "bash scripts/set-llm-key.sh" in the project folder and restart with "docker compose up -d --wait".',
  },
  {
    q: 'The chat button doesn’t show on my website',
    a: 'Check the three steps on Publish: the site’s exact address (with https://) is listed, the code is pasted before </body>, and the bot is live. Then use "Check my site".',
  },
  {
    q: 'My Telegram bot doesn’t answer',
    a: 'Make sure the bot is live and Telegram shows "Connected" on Publish. New people are asked to press "Agree" before the bot answers them.',
  },
  {
    q: 'I didn’t get an email',
    a: 'On your own computer, Replyo’s emails never reach real inboxes: open the local mailbox at http://localhost:8025 to find invitations and password resets.',
  },
  {
    q: 'A customer wants to talk to a person',
    a: 'Customer care bots hand the chat over. It appears in the Inbox under Waiting: press Take, reply, then Resolve it or hand it back to the AI.',
  },
  {
    q: 'Letting customers book a time (a court, a chair, an appointment)',
    a: 'Open the bot → Bookings tab and switch bookings on. Set the rules, add resources (what gets busy, like Turf A) and services (what people book: length, start times, buffer, price). Customers then ask in the chat; the bot offers free slots, holds the one they pick while they confirm, and gives them a reference. Two people can never get the same slot. The Bookings page shows each day: add phone bookings, block time, approve or cancel.',
  },
  {
    q: 'Asking for an advance, and reminding customers',
    a: 'On the Bookings tab, connect your Razorpay under Payments (test keys), then give a service an advance: the full price, a fixed amount or a percentage. After the customer says YES they get a payment link; paying it books the slot. Cancelling before your refund deadline returns the advance; you can refund any booking from the Bookings page. Under Reminders, choose when customers are reminded (a day before and a few hours before); for WhatsApp customers who wrote more than a day ago, add the template names you got approved in WhatsApp Manager. Insights → Bookings shows how full each resource was and the advances collected.',
  },
  {
    q: 'Typing the same answers again and again',
    a: 'Owners and admins can save them: Inbox → Saved replies, each with a shortcut. Then in the reply box type / and the start of it (/ref finds /refund) and press Enter. Or press "Draft with AI": the bot writes a reply from its content for you to check, change and send — it never sends by itself.',
  },
];

export function Help() {
  return (
    <div className="stack help">
      <PageHeader
        title="Help"
        description="Everything you need to get your first bot answering customers, in about five minutes of reading."
      />
      <nav className="chips help-toc" aria-label="On this page">
        {SECTIONS.map((s) => (
          <a key={s.id} className="chip" href={`#${s.id}`}>
            {s.label}
          </a>
        ))}
      </nav>

      <section className="card help-ask" aria-labelledby="ask-title">
        <span className="help-step-icon" aria-hidden="true">
          <Sparkles />
        </span>
        <div>
          <h2 id="ask-title">Or just ask</h2>
          <p>
            Press <strong>Ask Replyo</strong> at the top of the sidebar ({ASSISTANT_SHORTCUT}) and
            type what you want: “make a Q&amp;A bot called Bakery Help”, “add our opening hours”,
            “rename it to Bakery Desk”, “put it on my website”, or “how do hand-overs work?”. It
            does each step for you and takes you to where it happened. It asks before putting a bot
            live, and never needs a password, token or key.
          </p>
        </div>
      </section>

      <section className="card" id="first-bot" aria-labelledby="first-bot-title">
        <h2 id="first-bot-title">Your first bot, start to finish</h2>
        <ol className="help-steps">
          {FIRST_BOT.map((step) => (
            <li key={step.title}>
              <span className="help-step-icon" aria-hidden="true">
                <step.icon />
              </span>
              <div>
                <h3>{step.title}</h3>
                <p>{step.text}</p>
              </div>
            </li>
          ))}
        </ol>
        <div className="row">
          <Link className="button" to="/bots/new">
            Make a bot now
            <ArrowRight aria-hidden="true" />
          </Link>
        </div>
      </section>

      <section id="channels" aria-labelledby="channels-title">
        <h2 id="channels-title">Where your customers can chat</h2>
        <div className="help-grid">
          {CHANNELS.map((c) => (
            <div key={c.title} className="card help-channel">
              <div className="help-channel-head">
                <span className="help-step-icon" aria-hidden="true">
                  <c.icon />
                </span>
                <h3>{c.title}</h3>
                <span className="badge">{c.setup}</span>
              </div>
              <p>{c.text}</p>
            </div>
          ))}
        </div>
        <p className="muted small">
          All four are on each bot’s Publish tab. One bot can use them all at once.
        </p>
      </section>

      <section className="card" id="how-it-works" aria-labelledby="how-title">
        <h2 id="how-title">How an answer is made</h2>
        <ol className="help-flow">
          {HOW_IT_WORKS.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ol>
      </section>

      <section className="card" id="pages" aria-labelledby="pages-title">
        <h2 id="pages-title">Every page, in one line</h2>
        <dl className="help-pages">
          {PAGES.map((p) => (
            <div key={p.to}>
              <dt>
                <Link to={p.to}>{p.name}</Link>
              </dt>
              <dd>{p.text}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section className="card" id="words" aria-labelledby="words-title">
        <h2 id="words-title">Words you’ll see</h2>
        <dl className="definitions">
          {WORDS.map((w) => (
            <div key={w.word}>
              <dt>{w.word}</dt>
              <dd>{w.meaning}</dd>
            </div>
          ))}
        </dl>
      </section>

      <section className="card" id="troubleshooting" aria-labelledby="problems-title">
        <h2 id="problems-title">Something not working?</h2>
        <div className="help-faq">
          {PROBLEMS.map((p) => (
            <details key={p.q}>
              <summary>{p.q}</summary>
              <p>{p.a}</p>
            </details>
          ))}
        </div>
      </section>

      <p className="muted small help-foot">
        <BookOpen aria-hidden="true" />
        Still stuck? The project’s README has the developer details: the chat API, the React kit and
        the command line.
      </p>
    </div>
  );
}
