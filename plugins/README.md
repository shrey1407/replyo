# Plugins

Plugins add tools to Replyo's AI without editing the core, so upgrading stays a `git pull`
away ([D-048](../docs/DECISIONS.md), [D-081](../docs/DECISIONS.md)). The interface is
`@replyo/plugin-api`, version 1: small on purpose, because changing it breaks plugins.

## Write one

A plugin is a name and some tools. A tool is a name, a description for the AI, a
[zod](https://zod.dev) schema for its input, the skills that switch it on, and `run`:

```ts
import { definePlugin, defineTool, PLUGIN_API_VERSION } from '@replyo/plugin-api';
import { z } from 'zod';

const loyaltyPoints = defineTool({
  name: 'get_loyalty_points',
  description: "The customer's loyalty points. Use it when they ask about points or rewards.",
  input: z.object({}),
  skills: ['orders'],
  needsCustomer: true, // only then is context.chat.customer filled in
  async run(_input, context) {
    // Only what a channel vouched for: never a number the person typed or the AI chose.
    const phone = context.chat?.customer.phoneE164;
    if (!phone) return { status: 'phone_needed' };
    const res = await fetch(`https://loyalty.example/points?phone=${encodeURIComponent(phone)}`, {
      signal: context.signal, // stopped at 5 seconds
    });
    return { points: ((await res.json()) as { points: number }).points };
  },
});

export default definePlugin({ apiVersion: PLUGIN_API_VERSION, name: 'loyalty', tools: [loyaltyPoints] });
```

Then put it in a folder here and add it to the list in [index.ts](index.ts).

## What Replyo does for every tool

- offers it only to bots whose skills switch it on (`handoff`, `tickets`, `orders`, `leads`;
  none listed means every bot);
- checks the AI's arguments against your schema before `run` is called — an invalid call goes
  back to the AI once with the reason;
- stops `run` after 5 seconds (pass `context.signal` to `fetch`), and turns a throw or a
  timeout into "unavailable" for the AI;
- sends your result to the AI as JSON, cut at 4,000 characters: return only what it needs;
- records each call (tool, outcome, time taken), never its input or result.

`context` holds the account ID, the bot, and — in a real chat — the channel and the language.
A tool that sets `needsCustomer: true` also gets the **verified customer**: the WhatsApp
sender's number, the phone a Telegram customer shared with Telegram's own button, or the user
the owner's server signed for on the web. Other tools get none of it. `context` never holds the
database. A plugin written for another interface version, a tool name that's taken
or badly formed, or an input that isn't a zod object stops the worker at start, with a message
saying which plugin.

## The sample

[delivery-pincode](delivery-pincode/index.ts) answers "do you deliver to 560001?" from a demo
delivery table: metro pin codes in 1–2 days, islands slower and prepaid only, Army postal codes
not served.
