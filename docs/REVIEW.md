# Code review — November 2026

After Phase 6, the whole codebase was reviewed end to end, the problems found were fixed with
tests, and the dashboard was redesigned. This page records how the review was run, what it found,
what changed, and what is knowingly left for later.

## How it was run

- **Six reviewers, one area each,** reading the code without changing it: security and tenant
  isolation; the database and business logic (billing, accounts, insights); the message pipeline
  (channels → queue → AI → reply); the HTTP API and live updates; the frontends (dashboard and
  chat kit); build, configuration, CI, tests and docs.
- **A finding had to come with a concrete failure:** the input or state, and the wrong result.
  Anything a reviewer couldn't make fail was dropped or marked uncertain.
- **Fixes were made per area** by agents that owned separate files, so no two worked on the same
  code. Each one first checked the finding against the code — reviewers can be wrong — then fixed it,
  proved it with a test, and ran the type, lint, unit and integration checks. Integration test runs
  were serialised with a lock, because each run recreates the shared test database.

About 110 findings came back (13 security, 20 data, 20 pipeline, 16 API, 20 frontend plus 15 UX
issues, 18 build/config plus 8 test-coverage gaps). The ones below were fixed.

## The serious ones

| Area | What could go wrong | What changed |
|---|---|---|
| API stability | A website that redirects to a malformed address crashed the whole API process (an exception inside an event callback) | Refused like any other bad address; tested |
| API stability | The "is the bubble installed?" check ran backtracking regexes over a 2 MB page: one request could freeze the API for minutes | One linear pass with plain string searches, on capped input |
| Worker stability | Sitemap, robots.txt and Markdown-heading patterns were quadratic: one hostile sitemap froze the worker (every account's replies) for ~40 minutes | Linear parsers, size and entry caps, the time budget checked inside the loops |
| Worker stability | A 1 MB Word file that unpacks to hundreds of MB crashed the worker | The ZIP's table of contents is read first; too many parts, too much XML or a suspicious ratio is refused before unpacking |
| Web chat | Requests refused by their own narrow limit still counted toward the bot-wide limit, so one client could block a bot's chat for everyone | One atomic Redis script: a request counts against every limit or none |
| Billing | Deleting an account never cancelled its Razorpay subscription: the card kept being charged after the account was gone | Scheduling a deletion cancels the plan at the end of its paid month; the final deletion cancels anything still open first, and waits if Razorpay can't be reached |
| Billing | Paying for an older checkout page was ignored, and that subscription couldn't be cancelled | Earlier unpaid checkouts are cancelled; the account follows the subscription that was actually paid |
| Reliability | One account that failed during the nightly job stopped retention, deletions and rollups for every account | Each account and each step runs on its own; failures are logged by account and reported at the end |
| AI replies | When the AI failed, a bot with hand-over told the customer "the team will reply shortly" but created no hand-over, so nobody ever saw the chat | A real hand-over is started, with the failure kind in a note and a warning log |
| Dashboard | A reply typed for one customer stayed in the box when you opened another chat — one click could send private details to the wrong person | Each chat keeps its own draft; the chat view is keyed by conversation |
| Chat kit | Logged-in website visitors could end up chatting anonymously (a race between the page's `identify` and the frame starting) | A ready/identify handshake; stale sessions and history pages from a previous person are discarded |
| Chat kit | On phones, the bubble's launcher covered the Send button; tapping it closed the chat and lost the message | The launcher hides while the chat is open; the draft is kept |
| Release | The kit's release workflow could never publish (its size check needed files it never built) | The workflow builds what it checks |

## Other fixes, by area

- **Security:** the sign-in lockout could be abused to keep any owner locked out indefinitely — locks
  are now per address and IP, refused attempts don't count, a reset clears them, and guessing from
  many addresses meets a "are you a person" check instead of a hard lock. Sign-up, confirmation and
  invitation emails are capped per recipient. Making someone an admin needs "confirm it's you", like
  owner grants. Fetch errors no longer reveal which internal hostnames exist. "Export everything" no
  longer contains web visitors' session IDs. Customers' photos are never cached by the browser.
  An agent can't take a chat away from the colleague who claimed it. The database itself now refuses
  to shorten an account's 30 days before deletion.
- **Web chat API:** paused or draft bots and suspended or closing accounts no longer chat (they say
  "not available right now"); event streams can't leak when a client leaves early, are capped per
  session and address, re-check revoked keys, and replay history in batches; server-to-server
  messages count toward the bot's limits and secret keys are capped; a deleted bot can't be made live
  again; conversation pages don't skip chats at page boundaries; shutdown drains before closing.
- **Billing and accounts:** a halted subscription can be paid again or cancelled; a subscription that
  stopped syncing doesn't keep the paid plan forever; a cancel is recorded only after Razorpay agrees;
  an older Razorpay answer can't overwrite a newer one; "Export everything" respects backpressure
  instead of buffering the whole ZIP in memory; a person's data export includes their leads, tickets
  and notes.
- **AI and messages:** tool rounds no longer count as extra "AI replies" against the plan; erasing
  someone's data no longer refunds the bot's daily budget; unpriced models still count toward the
  budget (at a conservative price); WhatsApp replies keep text like `<WELCOME10>`; the Telegram drift
  check compares the full webhook URL and emails the owners; shared phone numbers keep their country;
  reply caps and plan limits hand the chat to the team instead of going silent; a photo album gets one
  "please type" reply, not one per photo; billed tokens are recorded even when the model's answer is
  rejected; an AI reply can't go out after an agent takes over; the inbox's Retry sends at once.
- **Data:** indexes for every foreign-key cascade and for the export's paging; plan-usage emails use
  the same month as the usage count; back-dated WhatsApp prices reach days already rolled up; test
  chats are left out of insights; rollups lock per account without blocking the account's row;
  migrations give up after 10 s waiting for a lock; developer commands refuse outside local/test.
- **Frontend:** errors in confirm dialogs show inside the dialog; Enter in a dialog can't submit the
  page's form behind it; every dialog has its own title; agents land on a tab they're allowed to see;
  changing a bot's type resets its skills as promised; Android's notification API no longer crashes
  the dashboard; a page that crashes shows a friendly error with a way back; live updates reconnect on
  their own after a temporary server error; page titles and focus follow navigation; form borders
  meet the 3:1 contrast rule; the chat kit's dark mode works, follows the conversation, and counts
  only new replies as unread.

## The redesign

The dashboard was rebuilt on a small design system in plain CSS (no framework): colour, type,
spacing and radius tokens with a dark theme; a sidebar that becomes a drawer on phones; consistent
page headers, cards, buttons, badges, tables, empty states and loading states; icons (lucide);
single-series column charts with hover and keyboard tooltips and a table view; a three-pane inbox;
a centred sign-in card; a polished chat kit and link page. The browser tests select by role, label
and text, so they kept working unchanged. See D-114.

## Left for later (known, not forgotten)

- PDFs: a cap on extracted text, and running file parsing in a separate thread with memory and time
  limits (it needs a second bundle entry). Word files are already guarded.
- Agents limited to their assigned chats on health-topic bots (the docs promise it; the inbox lists
  need core changes).
- The leads CSV stops at 10,000 rows (needs a paging cursor in the leads query).
- WhatsApp: retry failures that Meta reports later as retryable; handle "changed number" messages.
- Telegram replies longer than 4,096 characters are not split; a lead question can stay "asked" if
  its consent message is cancelled.
- The outbound rate limit is platform-wide rather than per bot; the reconciler shares a queue with
  slow housekeeping jobs; there's no single deadline across a whole AI turn.
- Two checkouts started at the very same moment can still both be paid.
- On the Costs page, an erased chat's AI cost moves to "Reading content" in past days.
