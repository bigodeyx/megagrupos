/**
 * Stopping the verifier. A command waiting in the database is neither cancelled nor done: the first
 * signal waits for every request to end before closing the pools (closing them earlier would drop,
 * silently, a write still waiting for the reserved connection). A second signal forces the exit and
 * says what that means.
 */
export function createShutdown(options: {
  server: { close(): unknown; pendingRequests(): number };
  pools: { end(): Promise<unknown> }[];
  log: (line: string) => void;
  exit: (code: number) => void;
  pollMs?: number;
  reportEveryMs?: number;
}): () => Promise<void> {
  const { server, pools, log, exit, pollMs = 100, reportEveryMs = 5_000 } = options;
  let started = false;
  let forced = false;
  return async () => {
    if (started) {
      forced = true;
      log(
        `verifier: forced exit with ${server.pendingRequests()} request(s) unfinished: ` +
          "a command already sent may still be committed, one not yet sent is lost",
      );
      return exit(1);
    }
    started = true;
    server.close();
    for (let waited = 0; server.pendingRequests() > 0; waited += pollMs) {
      if (forced) return;
      if (waited % reportEveryMs === 0) {
        log(
          `verifier: waiting for ${server.pendingRequests()} request(s); ` +
            "their database outcome is not known yet",
        );
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
    if (forced) return;
    await Promise.all(pools.map((pool) => pool.end()));
    exit(0);
  };
}
