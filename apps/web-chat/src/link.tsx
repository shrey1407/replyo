import { ChatPanel, lightTheme, ReplyoProvider } from '@replyo/react';
import { createRoot } from 'react-dom/client';

/**
 * A bot's shareable link page (GET /c/<handle>): the kit's <ChatPanel /> filling the screen on a
 * phone, with a QR code beside it on a computer — so anyone can chat without a website.
 */

const page = document.getElementById('replyo')!;
const handle = page.dataset.handle ?? '';
const nonce = page.dataset.nonce;
const accent = page.dataset.accent;

function LinkPage() {
  return (
    <ReplyoProvider
      apiUrl={location.origin}
      bot={handle}
      locale={navigator.language}
      nonce={nonce}
      theme={lightTheme(accent && /^#[0-9a-f]{3,8}$/i.test(accent) ? { accentColor: accent } : {})}
    >
      <main className="page">
        <section className="chat">
          <ChatPanel autoFocus />
        </section>
        <aside className="qr">
          <img src={`/c/${handle}/qr.svg`} width={180} height={180} alt="QR code for this chat" />
          <p>Scan to chat on your phone</p>
        </aside>
      </main>
    </ReplyoProvider>
  );
}

// Written as React; build.mjs compiles it with Preact, which is much smaller.
createRoot(page).render(<LinkPage />);
