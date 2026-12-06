export function createDrain() {
  let draining = false;
  let active = 0;
  let settled: (() => void) | undefined;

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
  };
}

export type Drain = ReturnType<typeof createDrain>;
