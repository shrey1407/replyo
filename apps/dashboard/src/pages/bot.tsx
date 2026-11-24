import { useQuery } from '@tanstack/react-query';
import { NavLink, Outlet, useParams } from 'react-router';
import { get } from '../api';
import { templateLabel } from '../format';
import { useCan } from '../session';
import type { Bot } from '../types';
import { Badge, BotAvatar, ErrorNotice, Loading } from '../ui';
import { STATUS_LABEL, STATUS_TONE } from './bots';

export function useBotId(): string {
  const { botId } = useParams();
  if (!botId) throw new Error('no bot in the address');
  return botId;
}

export function useBot(botId: string) {
  return useQuery({ queryKey: ['bot', botId], queryFn: () => get<Bot>(`/api/bots/${botId}`) });
}

/** One bot: its name and status, and the builder's tabs. */
export function BotLayout() {
  const botId = useBotId();
  const can = useCan();
  const bot = useBot(botId);
  if (bot.isPending) return <Loading what="the bot" />;
  if (bot.error) return <ErrorNotice error={bot.error} />;
  const b = bot.data;
  return (
    <div>
      <div className="row">
        <BotAvatar name={b.name} appearance={b.appearance} size={44} />
        <div>
          <h1 style={{ margin: 0 }}>{b.name}</h1>
          <span className="muted small">
            {templateLabel(b.template)} ·{' '}
            <Badge tone={STATUS_TONE[b.status]}>{STATUS_LABEL[b.status]}</Badge>
          </span>
        </div>
      </div>
      <nav className="tabs" aria-label="Bot">
        {can('content:read') ? (
          <NavLink to={`/bots/${botId}`} end>
            Content
          </NavLink>
        ) : null}
        {can('bots:write') ? <NavLink to={`/bots/${botId}/settings`}>Settings</NavLink> : null}
        <NavLink to={`/bots/${botId}/publish`}>Publish</NavLink>
        {can('content:read') ? <NavLink to={`/bots/${botId}/gaps`}>Gap list</NavLink> : null}
      </nav>
      <Outlet />
    </div>
  );
}
