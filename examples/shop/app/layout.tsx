import Link from 'next/link';
import type { ReactNode } from 'react';
import { replyoConfig } from '../lib/config';
import { currentUser } from '../lib/users';
import { ChatProvider } from './chat-provider';
import { logout } from './login/actions';
import './globals.css';

export const metadata = { title: 'Kurta Corner — example shop' };

export default async function RootLayout({ children }: { children: ReactNode }) {
  const user = await currentUser();
  const { apiUrl, publishableKey } = replyoConfig();
  return (
    <html lang="en">
      <body>
        <ChatProvider apiUrl={apiUrl} publishableKey={publishableKey} userId={user?.id ?? null}>
          <header className="shop-header">
            <Link href="/" className="shop-logo">
              Kurta Corner
            </Link>
            <nav>
              <Link href="/help">Help</Link>
              {user ? (
                <form action={logout}>
                  <span data-testid="who">{user.name}</span>{' '}
                  <button type="submit" className="shop-button">
                    Log out
                  </button>
                </form>
              ) : (
                <Link href="/login" className="shop-button">
                  Log in
                </Link>
              )}
            </nav>
          </header>
          <main className="shop-main">{children}</main>
        </ChatProvider>
      </body>
    </html>
  );
}
