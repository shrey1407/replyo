/** Reads a response body, refusing more than `maxBytes` (a size header can lie, or be absent). */
export async function readLimited(
  response: Response,
  maxBytes: number,
  tooBig: (status: number) => Error,
): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel();
    throw tooBig(413);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  if (response.body) {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      total += chunk.byteLength;
      if (total > maxBytes) throw tooBig(413);
      chunks.push(Buffer.from(chunk));
    }
  }
  return Buffer.concat(chunks);
}
