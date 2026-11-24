# Example shop (Next.js + @replyo/react)

A small shop with the Replyo chat: a bubble on every page, an inline panel on /help, and a
pretend login, so a logged-in customer's chat follows them to any device.

1. Build the kit, and start Replyo (`docker compose up`, or `pnpm dev`).
2. Give the bot a key, an identity secret and this shop's origin:

   ```bash
   pnpm replyo keys:create demo-store --type publishable
   pnpm replyo identity:rotate demo-store
   pnpm replyo web:origins demo-store --add http://localhost:3100
   ```

3. Put them in `examples/shop/.env.local` (git-ignored), never in code:

   ```dotenv
   REPLYO_API_URL=http://localhost:3000
   REPLYO_PUBLISHABLE_KEY=pk_…
   REPLYO_IDENTITY_SECRET=idsec_…
   ```

4. `pnpm build:kit && pnpm --filter @replyo/example-shop dev`, then open http://localhost:3100.

What to look at: `app/chat-provider.tsx` (the provider, and switching users),
`app/api/replyo-token/route.ts` (the server signs who the customer is), and `app/globals.css`
(an aggressive CSS reset the kit's styles survive).
