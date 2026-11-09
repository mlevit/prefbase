import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** One request the fake API received. */
export interface Received {
  method: string;
  path: string;
  headers: IncomingMessage["headers"];
  body: string;
}

export type Handler = (req: Received, res: ServerResponse) => void;

/**
 * A fake HTTP API on 127.0.0.1 and a free port, for the ctx.fetch tests. Each test lists `host` in the allowed hosts
 * for that test only. `routes` maps a path to a handler. An unknown path answers 404.
 */
export interface FakeApi {
  /** `127.0.0.1:<port>`, the entry for PREFBASE_FUNCTION_ALLOWED_HOSTS. */
  host: string;
  port: number;
  url: string;
  received: Received[];
  routes: Map<string, Handler>;
  /** While true, every request answers 503. */
  down: boolean;
  close(): Promise<void>;
}

export async function startFakeApi(): Promise<FakeApi> {
  const api: Partial<FakeApi> & { received: Received[]; routes: Map<string, Handler>; down: boolean } = { received: [], routes: new Map(), down: false };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const path = (req.url ?? "/").split("?")[0] ?? "/";
      const received = { method: req.method ?? "GET", path, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
      api.received.push(received);
      if (api.down) {
        res.writeHead(503, { "content-type": "text/plain" }).end("down");
        return;
      }
      const handler = api.routes.get(path);
      if (handler === undefined) res.writeHead(404, { "content-type": "text/plain" }).end("not found");
      else handler(received, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const close = () =>
    new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    });
  const out: FakeApi = Object.assign(api, { host: `127.0.0.1:${port}`, port, url: `http://127.0.0.1:${port}`, close });
  return out;
}

/** A handler that answers JSON. */
export function json(value: unknown, status = 200): Handler {
  return (_req, res) => {
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
  };
}
