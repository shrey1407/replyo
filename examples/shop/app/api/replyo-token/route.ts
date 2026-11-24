import { signIdentityToken } from '@replyo/client/server';
import { currentUser } from '../../../lib/users';

/**
 * The shop's server vouches for its logged-in customer: a short-lived identity token, signed
 * with the bot's identity secret, which never leaves this server (D-062).
 */
export async function GET() {
  const user = await currentUser();
  const secret = process.env.REPLYO_IDENTITY_SECRET;
  if (!user || !secret) return new Response(null, { status: 204 });
  const token = await signIdentityToken(
    { id: user.id, email: user.email, phone: user.phone, name: user.name },
    secret,
    { expiresInSeconds: 600 },
  );
  return new Response(token, {
    headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' },
  });
}
