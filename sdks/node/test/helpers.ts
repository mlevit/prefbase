import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, vi } from "vitest";
import { startFakeServer, type FakeServer } from "./fake-server.js";
import { createPrefbase } from "../src/client.js";
import { resetWarnings } from "../src/warn.js";
import type { Logger, PrefbaseClient, PrefbaseOptions } from "../src/types.js";

/** The values of the `settings` segment of `standardSegments()`. An interface on purpose: the generic must accept one. */
export interface Settings {
  theme: string;
  fontSize: number;
  notifications: boolean;
  timezone: string | null;
  ratio: number;
  tags: string[];
  children: { name: string; age?: number }[];
  limits: Record<string, number>;
}

/** A logger that keeps what it is given. */
export function collectLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  return { logger: { warn: (message) => void lines.push(message) }, lines };
}

/** Starts fake servers, makes folders and clients, and cleans up after each test. */
export function useWorld() {
  const servers: FakeServer[] = [];
  const dirs: string[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    resetWarnings();
    await Promise.all(servers.splice(0).map((s) => s.close()));
    await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
  });

  return {
    async server(options?: Parameters<typeof startFakeServer>[0]): Promise<FakeServer> {
      const server = await startFakeServer(options);
      servers.push(server);
      return server;
    },
    async dir(): Promise<string> {
      const dir = await mkdtemp(join(tmpdir(), "prefbase-sdk-"));
      dirs.push(dir);
      return dir;
    },
    client(server: FakeServer, options: Partial<PrefbaseOptions> = {}): PrefbaseClient {
      return createPrefbase({ url: server.url, token: server.token, project: server.project, ...options });
    },
  };
}

/** Moves the clock forward. Only `Date` is faked, so sockets and timers stay real. */
export function useClock() {
  vi.useFakeTimers({ toFake: ["Date"] });
  return {
    advance(ms: number): void {
      vi.setSystemTime(new Date(Date.now() + ms));
    },
  };
}

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
