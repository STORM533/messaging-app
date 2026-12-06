type Probe = () => Promise<boolean>;

function boundedProbe(probe: Probe, timeoutMs: number): Probe {
  let active: Promise<boolean> | undefined;

  return async () => {
    active ??= Promise.resolve()
      .then(probe)
      .catch(() => false)
      .finally(() => {
        active = undefined;
      });
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<false>((resolve) => {
      timer = setTimeout(resolve, timeoutMs, false);
    });
    try {
      return await Promise.race([active, deadline]);
    } finally {
      clearTimeout(timer);
    }
  };
}

export function createDatastoreProbes(
  mongo: Probe,
  redis: Probe,
  timeoutMs = 1000,
) {
  const checkMongo = boundedProbe(mongo, timeoutMs);
  const checkRedis = boundedProbe(redis, timeoutMs);

  return {
    checkMongo,
    checkRedis,
    async isReady() {
      const [mongoReady, redisReady] = await Promise.all([
        checkMongo(),
        checkRedis(),
      ]);
      return mongoReady && redisReady;
    },
  };
}

export function createReadiness(mongo: Probe, redis: Probe, timeoutMs = 1000) {
  return createDatastoreProbes(mongo, redis, timeoutMs).isReady;
}
