'use client';

import type { CSSProperties } from 'react';
import { PanelBody, useDraft, useThemeRoot } from './parts.js';

export interface ChatPanelProps {
  /** Show the bot's name at the top (default: true). */
  showHeader?: boolean;
  /** Put the cursor in the message field when it appears. */
  autoFocus?: boolean;
  /** Shows a close button in the header, which calls this. */
  onClose?: () => void;
  className?: string;
  style?: CSSProperties;
}

/** The whole chat, inline: it fills its container (give the container a height). */
export function ChatPanel({
  showHeader = true,
  autoFocus,
  onClose,
  className,
  style,
}: ChatPanelProps) {
  const root = useThemeRoot();
  const draft = useDraft();
  return (
    <div
      className={`replyo-root replyo-panel-root ${root.className}${className ? ` ${className}` : ''}`}
      style={{ ...root.style, ...style }}
    >
      {root.styles}
      <PanelBody showHeader={showHeader} autoFocus={autoFocus} onClose={onClose} draft={draft} />
    </div>
  );
}
