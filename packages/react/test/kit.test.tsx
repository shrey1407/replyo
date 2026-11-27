/**
 * @replyo/react with Testing Library, against the fake chat API: the components, the hook,
 * themes, English and Hindi, keyboard and screen readers, and text that never becomes HTML
 * (T-35, EC-R07, EC-R12, EC-P10).
 */
import { createReplyoClient, memoryStorage, type ReplyoClient } from '@replyo/client';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeChatApi } from '../../client/test/fake-api.js';
import {
  autoTheme,
  ChatBubble,
  ChatPanel,
  darkTheme,
  lightTheme,
  ReplyoProvider,
  useReplyoChat,
} from '../src/index.js';

const API = 'https://api.replyo.test';
const KEY = `pk_${'k'.repeat(32)}`;

function clientFor(api: FakeChatApi, key = KEY): ReplyoClient {
  return createReplyoClient({
    apiUrl: API,
    publishableKey: key,
    fetch: api.fetch,
    storage: memoryStorage(),
    timing: { retryBaseMs: 10, retryMaxMs: 50, pollMs: 20, typingMs: 300 },
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderKit(
  ui: React.ReactNode,
  api = new FakeChatApi({ autoReply: true }),
  props: Partial<Parameters<typeof ReplyoProvider>[0]> = {},
) {
  const client = clientFor(api);
  const view = render(
    <ReplyoProvider apiUrl={API} client={client} {...props}>
      {ui}
    </ReplyoProvider>,
  );
  return { api, client, view };
}

const live = (client: ReplyoClient) =>
  waitFor(() => expect(client.getState().connection).toBe('live'));

describe('<ChatPanel />', () => {
  it('greets, shows the AI and privacy notice, and labels everything for screen readers', async () => {
    const { client } = renderKit(<ChatPanel />);
    await live(client);
    expect(
      await screen.findByText("Hi! I'm the assistant for Kurta Corner. How can I help?"),
    ).toBeTruthy();
    const log = screen.getByRole('log');
    expect(log.getAttribute('aria-live')).toBe('polite');
    expect(screen.getByLabelText('Your message').tagName).toBe('TEXTAREA');
    const privacy = screen.getByRole('link', { name: 'Privacy notice' });
    expect(privacy.getAttribute('href')).toBe('https://replyo.example/privacy');
    expect(screen.getByText(/You're chatting with Kurta Corner's AI assistant/)).toBeTruthy();
  });

  it('sends with Enter, shows the message at once, then "typing…" and the reply', async () => {
    const user = userEvent.setup();
    const { client } = renderKit(<ChatPanel />);
    await live(client);
    const input = screen.getByLabelText('Your message');
    await user.type(input, 'Do you ship to Pune?{Enter}');
    expect((input as HTMLTextAreaElement).value).toBe('');
    const log = screen.getByRole('log');
    expect(within(log).getByText('Do you ship to Pune?')).toBeTruthy();
    expect(await within(log).findByText('(mock AI) You said: Do you ship to Pune?')).toBeTruthy();
    // The notice is shown before the first message only.
    expect(screen.queryByText(/You're chatting with/)).toBeNull();
  });

  it('adds a new line with Shift+Enter instead of sending', async () => {
    const user = userEvent.setup();
    const { api, client } = renderKit(<ChatPanel />);
    await live(client);
    const input = screen.getByLabelText('Your message');
    await user.type(input, 'line one{Shift>}{Enter}{/Shift}line two');
    expect((input as HTMLTextAreaElement).value).toBe('line one\nline two');
    expect(api.requestsTo('POST', '/v1/messages')).toHaveLength(0);
    await user.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(api.requestsTo('POST', '/v1/messages')).toHaveLength(1));
  });

  it('shows HTML and scripts as plain text, and links only http(s) addresses (EC-P10, T-35)', async () => {
    const api = new FakeChatApi();
    const { client, view } = renderKit(<ChatPanel />, api);
    await live(client);
    act(() => {
      api.reply(
        '<img src=x onerror="alert(1)"><script>alert(2)</script> see https://shop.example/returns. or javascript:alert(3)',
        {
          sources: [
            { title: 'Returns policy', url: 'https://shop.example/returns', page: 2 },
            { title: 'Sneaky', url: 'javascript:alert(4)' },
          ],
        },
      );
    });
    const log = screen.getByRole('log');
    await within(log).findByText(/<img src=x/);
    expect(view.container.querySelector('script, img')).toBeNull();
    const links = within(log).getAllByRole('link');
    expect(links.map((a) => a.getAttribute('href'))).toEqual([
      'https://shop.example/returns',
      'https://shop.example/returns',
    ]);
    for (const link of links) expect(link.getAttribute('rel')).toContain('noopener');
    expect(within(log).getByText('Returns policy (p. 2)')).toBeTruthy();
    expect(within(log).getByText('Sneaky').tagName).toBe('LI');
  });

  it('shows a message waiting for a connection, and one that was refused, with Retry', async () => {
    const user = userEvent.setup();
    const api = new FakeChatApi();
    const { client } = renderKit(<ChatPanel />, api);
    await live(client);
    api.online = false;
    await user.type(screen.getByLabelText('Your message'), 'are you there?{Enter}');
    expect(await screen.findByText('Waiting for a connection…')).toBeTruthy();
    api.online = true;
    await waitFor(() => expect(screen.queryByText('Waiting for a connection…')).toBeNull());

    api.forced.set('/v1/messages', [
      { status: 400, body: { error: 'invalid_request', message: 'no' } },
    ]);
    await user.type(screen.getByLabelText('Your message'), 'refused{Enter}');
    await user.click(await screen.findByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByText('Not sent.', { exact: false })).toBeNull());
  });

  it('asks for the bot check while the bot is under attack', async () => {
    const api = new FakeChatApi();
    api.forced.set('/v1/sessions', [
      {
        status: 403,
        body: { error: 'bot_check_required', message: 'x', siteKey: '1x00000000000000000000AA' },
      },
    ]);
    renderKit(<ChatPanel />, api);
    expect(
      await screen.findByRole('group', {
        name: 'Please confirm you are a person to start chatting.',
      }),
    ).toBeTruthy();
    expect(screen.queryByLabelText('Your message')).toBeNull();
  });

  it("says calmly that a paused bot's chat isn't available, rather than showing an error", async () => {
    const api = new FakeChatApi();
    api.forced.set('/v1/sessions', [
      { status: 403, body: { error: 'bot_unavailable', message: 'Paused by the owner.' } },
    ]);
    renderKit(<ChatPanel />, api);
    const notice = await screen.findByText("This chat isn't available right now.");
    expect(notice.getAttribute('role')).toBe('status');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByLabelText<HTMLTextAreaElement>('Your message').disabled).toBe(true);
  });

  it('speaks Hindi with locale="hi"', async () => {
    const { client } = renderKit(<ChatPanel />, new FakeChatApi(), { locale: 'hi' });
    await live(client);
    expect(screen.getByLabelText('आपका संदेश')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'भेजें' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'गोपनीयता सूचना' })).toBeTruthy();
  });

  it('lets an app override any text', async () => {
    renderKit(<ChatPanel />, new FakeChatApi(), { strings: { placeholder: 'Ask Kurta Corner…' } });
    expect(await screen.findByPlaceholderText('Ask Kurta Corner…')).toBeTruthy();
  });

  it("doesn't send with the Enter that ends an IME composition (Safari's key code 229)", async () => {
    const { api, client } = renderKit(<ChatPanel />);
    await live(client);
    const input = screen.getByLabelText('Your message');
    await userEvent.setup().type(input, 'नमस्ते');
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 229 });
    expect((input as HTMLTextAreaElement).value).toBe('नमस्ते');
    fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 });
    await waitFor(() => expect(api.requestsTo('POST', '/v1/messages')).toHaveLength(1));
  });

  it('says so when earlier messages fail to load, and loads them on a second try', async () => {
    const user = userEvent.setup();
    const api = new FakeChatApi();
    for (let i = 0; i < 31; i += 1) api.add({ author: 'bot', text: `Old reply ${i}` });
    const { client } = renderKit(<ChatPanel />, api);
    await live(client);
    api.forced.set('/v1/messages', [{ status: 500, body: { error: 'x', message: 'down' } }]);
    await user.click(screen.getByRole('button', { name: 'Earlier messages' }));
    const error = 'Something went wrong. Please try again later.';
    expect(await screen.findByText(error)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'Earlier messages' }));
    expect(await screen.findByText('Old reply 0')).toBeTruthy();
    expect(screen.queryByText(error)).toBeNull();
  });

  it("empties an unsent message when someone else's chat starts (EC-P12)", async () => {
    const api = new FakeChatApi();
    vi.stubGlobal('fetch', api.fetch);
    const token = (sub: string) => `h.${btoa(JSON.stringify({ sub })).replace(/=+$/, '')}.s`;
    api.goodIdentityTokens.add(token('asha'));
    api.goodIdentityTokens.add(token('ravi'));
    const ui = (identityToken: string) => (
      <ReplyoProvider
        apiUrl={API}
        publishableKey={KEY}
        storage={null}
        identityToken={identityToken}
      >
        <ChatPanel />
      </ReplyoProvider>
    );
    const view = render(ui(token('asha')));
    await screen.findByText('Kurta Corner');
    const input = screen.getByLabelText<HTMLTextAreaElement>('Your message');
    await userEvent.setup().type(input, 'my flat number is');
    view.rerender(ui(token('ravi')));
    await waitFor(() => expect(input.value).toBe(''));
  });
});

describe('<ChatBubble />', () => {
  it('opens and closes with the launcher and Escape, and returns the focus (EC-R12)', async () => {
    const user = userEvent.setup();
    const { client } = renderKit(<ChatBubble />);
    await live(client);
    const launcher = screen.getByRole('button', { name: 'Open chat' });
    expect(launcher.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('dialog')).toBeNull();
    await user.click(launcher);
    const dialog = await screen.findByRole('dialog', { name: 'Kurta Corner' });
    expect(launcher.getAttribute('aria-expanded')).toBe('true');
    expect(document.activeElement).toBe(within(dialog).getByLabelText('Your message'));
    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Open chat' }));
  });

  it('counts replies that arrive while it is closed', async () => {
    const api = new FakeChatApi();
    const { client } = renderKit(<ChatBubble />, api);
    await live(client);
    act(() => void api.reply('Your order has shipped'));
    expect(await screen.findByLabelText('1 new message')).toBeTruthy();
    await userEvent.setup().click(screen.getByRole('button', { name: 'Open chat' }));
    expect(screen.queryByLabelText('1 new message')).toBeNull();
  });

  it("doesn't count the replies already in the chat as new", async () => {
    const api = new FakeChatApi();
    api.add({ author: 'bot', text: 'A reply from last week' });
    const { client } = renderKit(<ChatBubble />, api);
    await live(client);
    expect(screen.queryByLabelText(/new message/)).toBeNull();
    act(() => void api.reply('Your order has shipped'));
    expect(await screen.findByLabelText('1 new message')).toBeTruthy();
  });

  it('keeps what was being written when it closes, and says it is open (phones hide the launcher)', async () => {
    const user = userEvent.setup();
    const { client, view } = renderKit(<ChatBubble />);
    await live(client);
    const root = view.container.querySelector('.replyo-root')!;
    expect(root.hasAttribute('data-open')).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Open chat' }));
    expect(root.hasAttribute('data-open')).toBe(true);
    await user.type(screen.getByLabelText('Your message'), 'half a thought');
    await user.keyboard('{Escape}');
    expect(root.hasAttribute('data-open')).toBe(false);
    await user.click(screen.getByRole('button', { name: 'Open chat' }));
    expect(screen.getByLabelText<HTMLTextAreaElement>('Your message').value).toBe('half a thought');
  });
});

describe('themes', () => {
  it('sets --replyo-* variables on the kit only, never on the page', () => {
    const { view } = renderKit(<ChatPanel />, new FakeChatApi(), {
      theme: lightTheme({ accentColor: '#0f766e', radius: 'large', fontStack: 'rounded' }),
    });
    const root = view.container.querySelector<HTMLElement>('.replyo-root')!;
    expect(root.style.getPropertyValue('--replyo-accent')).toBe('#0f766e');
    expect(root.style.getPropertyValue('--replyo-radius')).toBe('20px');
    expect(document.documentElement.style.getPropertyValue('--replyo-accent')).toBe('');
    expect(document.head.querySelector('style[data-precedence]')?.textContent).toContain(
      '.replyo-root',
    );
  });

  it('follows the device with autoTheme(), and refuses CSS injection through a theme value', () => {
    const { view } = renderKit(<ChatPanel />, new FakeChatApi(), {
      theme: autoTheme({ accentColor: '#000;} body{display:none' }),
    });
    const root = view.container.querySelector<HTMLElement>('.replyo-root')!;
    const themeClass = [...root.classList].find((c) => c.startsWith('replyo-theme-'))!;
    const dark = [...document.head.querySelectorAll('style')].find((s) =>
      s.textContent?.includes(`.${themeClass}{`),
    );
    expect(dark?.textContent).toContain('@media (prefers-color-scheme: dark)');
    expect(dark?.textContent).not.toContain('}body');
    expect(darkTheme().vars['--replyo-background']).not.toBe(
      lightTheme().vars['--replyo-background'],
    );
  });

  it('puts both of autoTheme()’s modes in its stylesheet, where dark mode can win', () => {
    const { view } = renderKit(<ChatPanel />, new FakeChatApi(), {
      theme: autoTheme({ accentColor: '#0f766e' }),
    });
    const root = view.container.querySelector<HTMLElement>('.replyo-root')!;
    // Inline variables would always beat the dark-mode rule.
    expect(root.style.getPropertyValue('--replyo-accent')).toBe('');
    const themeClass = [...root.classList].find((c) => c.startsWith('replyo-theme-'))!;
    const css = [...document.head.querySelectorAll('style')]
      .map((s) => s.textContent ?? '')
      .find((text) => text.includes(`.${themeClass}{`));
    expect(css?.startsWith(`.${themeClass}{`)).toBe(true);
    expect(css).toContain('--replyo-accent:#0f766e');
    expect(css).toContain(`@media (prefers-color-scheme: dark){.${themeClass}{`);
  });
});

describe('the headless hook', () => {
  function CustomChat() {
    const { messages, send, status } = useReplyoChat();
    return (
      <div>
        <p data-testid="status">{status}</p>
        <button type="button" onClick={() => send('hello from my own UI')}>
          say hi
        </button>
        <ul>
          {messages.map((m) => (
            <li key={m.clientMessageId ?? m.id}>{`${m.author}: ${m.text}`}</li>
          ))}
        </ul>
      </div>
    );
  }

  it('gives your own design the same chat', async () => {
    renderKit(<CustomChat />);
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('ready'));
    await userEvent.setup().click(screen.getByRole('button', { name: 'say hi' }));
    expect(await screen.findByText('bot: (mock AI) You said: hello from my own UI')).toBeTruthy();
  });

  it('explains what is missing outside a provider', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(() => render(<CustomChat />)).toThrow(/ReplyoProvider/);
  });
});

describe('two bots on one page (EC-R07)', () => {
  it('keeps each provider’s chat to itself', async () => {
    const shopApi = new FakeChatApi();
    const clinicApi = new FakeChatApi();
    const shop = clientFor(shopApi);
    const clinic = clientFor(clinicApi, `pk_${'c'.repeat(32)}`);
    clinicApi.bot = { ...clinicApi.bot, name: 'Demo Clinic' };
    render(
      <>
        <section aria-label="shop">
          <ReplyoProvider apiUrl={API} client={shop}>
            <ChatPanel />
          </ReplyoProvider>
        </section>
        <section aria-label="clinic">
          <ReplyoProvider apiUrl={API} client={clinic}>
            <ChatPanel />
          </ReplyoProvider>
        </section>
      </>,
    );
    await live(shop);
    await live(clinic);
    act(() => void shopApi.reply('Only for the shop'));
    const shopArea = screen.getByRole('region', { name: 'shop' });
    const clinicArea = screen.getByRole('region', { name: 'clinic' });
    expect(await within(shopArea).findByText('Only for the shop')).toBeTruthy();
    expect(within(clinicArea).queryByText('Only for the shop')).toBeNull();
    expect(within(clinicArea).getByText('Demo Clinic')).toBeTruthy();
  });
});

describe('the provider', () => {
  it('makes its own client from a key, and starts it in the browser', async () => {
    const api = new FakeChatApi();
    vi.stubGlobal('fetch', api.fetch);
    render(
      <ReplyoProvider apiUrl={API} publishableKey={KEY} storage={null}>
        <ChatPanel />
      </ReplyoProvider>,
    );
    expect(await screen.findByText('Kurta Corner')).toBeTruthy();
    expect(api.requestsTo('POST', '/v1/sessions')).toHaveLength(1);
  });

  it('asks the app for a token, and a new user gets a new chat (EC-R10, EC-P12)', async () => {
    const api = new FakeChatApi();
    vi.stubGlobal('fetch', api.fetch);
    const token = (sub: string) => `h.${btoa(JSON.stringify({ sub })).replace(/=+$/, '')}.s`;
    api.goodIdentityTokens.add(token('asha'));
    api.goodIdentityTokens.add(token('ravi'));
    const getIdentityToken = vi.fn(() => Promise.resolve(token('asha')));
    const view = render(
      <ReplyoProvider
        apiUrl={API}
        publishableKey={KEY}
        storage={null}
        getIdentityToken={getIdentityToken}
      >
        <ChatPanel />
      </ReplyoProvider>,
    );
    await screen.findByText('Kurta Corner');
    expect(getIdentityToken).toHaveBeenCalled();
    expect(api.requestsTo('POST', '/v1/sessions')[0]?.body?.identityToken).toBe(token('asha'));
    view.rerender(
      <ReplyoProvider
        apiUrl={API}
        publishableKey={KEY}
        storage={null}
        getIdentityToken={getIdentityToken}
        identityToken={token('ravi')}
      >
        <ChatPanel />
      </ReplyoProvider>,
    );
    await waitFor(() =>
      expect(api.requestsTo('POST', '/v1/sessions').at(-1)?.body?.identityToken).toBe(
        token('ravi'),
      ),
    );
  });
});
