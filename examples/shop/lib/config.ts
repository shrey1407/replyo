/** Where the shop's chat comes from. Read on the server at request time, never baked in. */
export function replyoConfig() {
  const apiUrl = process.env.REPLYO_API_URL ?? 'http://localhost:3000';
  const publishableKey = process.env.REPLYO_PUBLISHABLE_KEY ?? '';
  return { apiUrl, publishableKey };
}
