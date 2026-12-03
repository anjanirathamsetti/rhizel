import { getDb } from '../db/client';
import { TRACES_CHANNEL } from '../repositories/trace-repository';
import { withAuth } from '../auth/guard';

/**
 * A server-sent events response that forwards every NOTIFY on `channel` until the client goes away.
 * Backed by PostgreSQL LISTEN/NOTIFY, so it works across server replicas (writes on one, UI on another).
 */
export async function notifyStream(req: Request, channel: string): Promise<Response> {
  const db = await getDb();
  const encoder = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream({
    async start(controller) {
      const send = (data: string) => {
        try {
          controller.enqueue(encoder.encode(data));
        } catch {
          cleanup();
        }
      };
      send(': connected\n\n');
      const unsub = await db.listen(channel, (payload) => send(`data: ${payload}\n\n`));
      const ping = setInterval(() => send(': ping\n\n'), 15000);
      cleanup = () => {
        unsub();
        clearInterval(ping);
      };
      req.signal.addEventListener('abort', () => {
        cleanup();
        try {
          controller.close();
        } catch {}
      });
    },
    cancel() {
      cleanup();
    },
  });
  return new Response(stream, {
    headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive' },
  });
}

/** Tells the UI when new traces arrive. */
export const GET = withAuth('viewer', (req: Request) => notifyStream(req, TRACES_CHANNEL));
