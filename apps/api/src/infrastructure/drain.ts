export function createDrain() {
  let draining = false;
  let active = 0;
  let settled: (() => void) | undefined;
  const cleanups = new Set<Promise<unknown>>();

  return {
    isDraining: () => draining,
    enter() {
      if (draining) return;
      active++;
      return () => {
        active--;
        if (active === 0) settled?.();
      };
    },
    start() {
      draining = true;
      if (active === 0) return Promise.resolve();
      return new Promise<void>((resolve) => {
        settled = resolve;
      });
    },
    trackCleanup(cleanup: Promise<unknown>) {
      cleanups.add(cleanup);
      void cleanup.then(
        () => cleanups.delete(cleanup),
        () => cleanups.delete(cleanup),
      );
    },
    async waitForCleanup() {
      await Promise.allSettled(cleanups);
    },
  };
}

export type Drain = ReturnType<typeof createDrain>;
