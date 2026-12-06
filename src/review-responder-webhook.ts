import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

export const RESPONDER_WAKEUP_PATH = "/review-responder/wakeup";
const replayWindowMs = 5 * 60_000;
const maxBodyBytes = 8192;
const maxRememberedEvents = 4096;

export function createResponderWakeupReceiver(options: {
  workspace: string;
  secret: string;
  wake: () => void;
  now?: () => number;
}) {
  const { workspace, secret, wake, now = Date.now } = options;
  const recent = new Map<string, number>();
  return async (request: IncomingMessage, response: ServerResponse) => {
    const end = (status: number) => response.writeHead(status, { connection: "close" }).end();
    if (request.method !== "POST" || request.url !== RESPONDER_WAKEUP_PATH) {
      end(404);
      return;
    }
    const timestamp = request.headers["x-commentary-timestamp"];
    const eventId = request.headers["x-commentary-event-id"];
    const deliveryId = request.headers["x-commentary-delivery-id"];
    const signature = request.headers["x-commentary-signature"];
    if (
      typeof timestamp !== "string" ||
      !/^\d{1,12}$/u.test(timestamp) ||
      Math.abs(now() - Number(timestamp) * 1000) > replayWindowMs ||
      typeof eventId !== "string" ||
      !/^whe_[\w-]{1,120}$/u.test(eventId) ||
      typeof deliveryId !== "string" ||
      !/^whd_[\w-]{1,120}$/u.test(deliveryId) ||
      typeof signature !== "string" ||
      !/^v1=[0-9a-f]{64}$/u.test(signature)
    ) {
      end(401);
      return;
    }

    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of request) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      length += bytes.length;
      if (length > maxBodyBytes) {
        end(413);
        return;
      }
      chunks.push(bytes);
    }
    const raw = Buffer.concat(chunks);
    const expected = createHmac("sha256", secret)
      .update(`${timestamp}.${eventId}.${deliveryId}.`)
      .update(raw)
      .digest();
    if (!timingSafeEqual(expected, Buffer.from(signature.slice(3), "hex"))) {
      end(401);
      return;
    }
    if (Math.abs(now() - Number(timestamp) * 1000) > replayWindowMs) {
      end(401);
      return;
    }
    let envelope: { version?: unknown; id?: unknown; type?: unknown; workspaceId?: unknown } | null;
    try {
      envelope = JSON.parse(raw.toString("utf8"));
    } catch {
      end(400);
      return;
    }
    if (
      !envelope ||
      envelope.version !== "1" ||
      envelope.id !== eventId ||
      envelope.type !== "review.responder.ready.v1" ||
      envelope.workspaceId !== workspace
    ) {
      end(403);
      return;
    }
    const received = now();
    for (const [id, until] of recent) {
      if (until > received) break;
      recent.delete(id);
    }
    end(204);
    if (recent.has(eventId)) return;
    if (recent.size >= maxRememberedEvents) recent.delete(recent.keys().next().value!);
    recent.set(eventId, received + 2 * replayWindowMs);
    wake();
  };
}

export async function listenForResponderWakeups(options: {
  address: string;
  port: number;
  workspace: string;
  secret: string;
  wake: () => void;
}) {
  const receive = createResponderWakeupReceiver(options);
  const server = createServer(
    {
      requestTimeout: 5000,
      headersTimeout: 5000,
      connectionsCheckingInterval: 1000,
      keepAliveTimeout: 1000,
    },
    (request, response) => {
      response.setTimeout(6000, () => response.destroy());
      void receive(request, response).catch(() => response.destroy());
    },
  );
  server.maxConnections = 32;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.address, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  return server;
}
