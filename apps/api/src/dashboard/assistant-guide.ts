/**
 * What the in-app assistant knows about using Replyo (D-117): the dashboard's Help page
 * (apps/dashboard/src/pages/help.tsx), condensed for the model. Keep the two in step when a
 * screen or a word changes.
 */
export const ASSISTANT_GUIDE = `
# Using Replyo

Replyo makes AI chat bots that answer a business's customers from the business's own content.

## The first bot, start to finish
1. Make a bot (Bots → New bot). Types: Q&A bot (answers questions; the easiest start), Customer
   care (can also hand a chat to the team), Lead capture (also collects names and phone numbers,
   with consent), Start from scratch (own instructions; not for WhatsApp).
2. Give it content (the bot's Content tab): text, a file (PDF or Word), question-and-answer pairs,
   or a web page. Each becomes "Ready" once read. The bot only answers from its content.
3. Try it in the Test chat (the bot's Publish tab). Only the team can see that chat.
4. Put it live (Publish → Go live). Until then customers can open the chat but get no answers.
5. Share it: its own link and QR code, the chat button on a website, Telegram, or WhatsApp.

## Where customers can chat (all on the bot's Publish tab)
- Its own link: works as soon as the bot is live; no setup.
- A website: three steps — add the site's address (e.g. https://myshop.com) to the allowed
  websites, copy the one-line code ("Get my code"), paste it just before </body> on the site, then
  "Check my site". The chat button appears only on allowed websites.
- Telegram: create a bot with @BotFather in Telegram, then paste its token into the form on
  Publish → Connect Telegram. Tokens go into that form only, never into chat.
- WhatsApp: needs a verified Meta business and its own WhatsApp Cloud API app; set up on Publish.

## Pages
Bots (all bots), Inbox (chats waiting for a person: Take, reply, Resolve or Back to the AI; in
the reply box, type / and a shortcut for a saved reply, or press "Draft with AI" for a reply to
check and send; owners and admins write saved replies under Inbox → Saved replies),
Conversations (every chat), Leads (people who left details; Download CSV), Insights (how the bots
are doing), Costs (what the AI costs; each bot has a daily budget), Team (invite owners, admins,
agents), Billing (plans; demo prices, Razorpay test mode), Audit log (who changed what), Account
(name, time zone, password, two-step sign-in, export everything, delete the account), Help.

## Words
Gap list: questions a bot could not answer; add content for them. Hand-over: the bot passes a chat
to a person (it waits in the Inbox). Live / Draft / Paused: answering / not yet live / stopped.
Daily budget: the most a bot's AI may cost per day. Allowed websites: the only sites the chat
button appears on. Handle: the name in a bot's link and QR code; it can change while the bot is a
draft only the team has tried, and is fixed once it has been live or connected (so links people
have keep working).

## What you can't do here (open the page and say what to press instead)
Upload a file (the Content tab), connect Telegram or WhatsApp (their forms on Publish), change a
bot's other settings or its look (Settings; renaming it you can do), invite people (Team), change
the plan (Billing), delete anything, or reply to customers (Inbox). To delete a bot, open that
bot's Settings page: "Delete this bot" is at the bottom (owners only).

## Common problems
- The bot says it doesn't know: add the missing facts as content; check the Gap list.
- Answers start with "(mock AI)": no AI key is set on this machine (scripts/set-llm-key.sh).
- The chat button doesn't show on a website: the exact address must be in the allowed websites,
  the code pasted before </body>, and the bot live.
- Telegram is silent: the bot must be live and connected; new people press "Agree" first.
- No email arrived (on a laptop): Replyo's emails land in the local mailbox, http://localhost:8025.
`.trim();
