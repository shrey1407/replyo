/**
 * Every bot has its own privacy notice (D-037, EC-J14): Telegram requires one, and every
 * first-contact notice links to it. The page lives under PRIVACY_POLICY_URL, one per handle.
 */
export const botPrivacyUrl = (baseUrl: string, handle: string): string =>
  `${baseUrl.replace(/\/+$/, '')}/${encodeURIComponent(handle)}`;
