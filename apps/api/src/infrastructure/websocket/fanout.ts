import { createAdapter } from "@socket.io/redis-adapter";
import type { RedisClientType } from "redis";
import type { Server, Socket } from "socket.io";

type BufferListener = (message: Buffer, channel: Buffer) => void;
const recoveryChannel = "messaging:fanout:resume";

export function createRealtimeFanout(redis: RedisClientType) {
  const publisher = redis.duplicate({ commandsQueueMaxLength: 256 });
  const subscriber = redis.duplicate({ commandsQueueMaxLength: 32 });
  const connections = new Set<Socket["conn"]>();
  const subscriptions: Array<() => Promise<void>> = [];
  let subscribed = false;
  let subscribing = false;
  let closed = false;
  let recoveryRequired = false;
  let recoveryRetry: NodeJS.Timeout | undefined;

  const isReady = () =>
    !closed && subscribed && publisher.isReady && subscriber.isReady;

  function reconnectClients() {
    // Engine.IO transport closure lets the client reconnect and request history.
    for (const connection of connections) connection.close(true);
  }

  function announceRecovery() {
    if (!recoveryRequired || recoveryRetry || !isReady()) return;
    recoveryRequired = false;
    void publisher.publish(recoveryChannel, "resume").catch(() => {
      recoveryRequired = true;
      recoveryRetry = setTimeout(() => {
        recoveryRetry = undefined;
        announceRecovery();
      }, 250).unref();
    });
  }

  function publicationFailed() {
    if (closed) return;
    reconnectClients();
    // Recipients on a healthy peer also need to catch up after a local loss.
    recoveryRequired = true;
    announceRecovery();
  }

  function subscribe() {
    if (closed || subscribed || subscribing || !subscriber.isReady) return;
    subscribing = true;
    void Promise.all(subscriptions.map((operation) => operation())).then(
      () => {
        subscribing = false;
        subscribed = true;
        announceRecovery();
      },
      () => {
        subscribing = false;
        setTimeout(subscribe, 250).unref();
      },
    );
  }

  const pub = {
    // These methods identify node-redis to the adapter.
    pSubscribe: publisher.pSubscribe,
    sSubscribe: publisher.sSubscribe,
    on: publisher.on.bind(publisher),
    off: publisher.off.bind(publisher),
    sendCommand: publisher.sendCommand.bind(publisher),
    publish(channel: string, message: string | Buffer) {
      // The adapter does not await publish promises. Never queue old packets
      // for replay after an outage or let a rejected publish crash the process.
      if (publisher.isReady)
        void publisher.publish(channel, message).catch(publicationFailed);
      else publicationFailed();
    },
  };
  const sub = {
    on: subscriber.on.bind(subscriber),
    off: subscriber.off.bind(subscriber),
    pSubscribe(pattern: string, listener: BufferListener) {
      subscriptions.push(() => subscriber.pSubscribe(pattern, listener, true));
    },
    subscribe(channels: string[], listener: BufferListener) {
      subscriptions.push(() => subscriber.subscribe(channels, listener, true));
    },
    pUnsubscribe(pattern: string, listener: BufferListener) {
      void subscriber.pUnsubscribe(pattern, listener, true).catch(() => {});
    },
    unsubscribe(channel: string, listener: BufferListener) {
      void subscriber.unsubscribe(channel, listener, true).catch(() => {});
    },
  };

  return {
    isReady,
    attach(io: Server, recordConnections?: (count: number) => void) {
      io.engine.on("connection", (connection: Socket["conn"]) => {
        connections.add(connection);
        recordConnections?.(connections.size);
        connection.once("close", () => {
          connections.delete(connection);
          recordConnections?.(connections.size);
        });
      });
      subscriptions.push(() =>
        subscriber.subscribe(recoveryChannel, reconnectClients),
      );
      io.adapter(
        createAdapter(pub, sub, { publishOnSpecificResponseChannel: true }),
      );
      subscriber.on("ready", subscribe);
      for (const client of [publisher, subscriber]) {
        client.on("ready", announceRecovery);
        client.on("error", () => {
          if (!client.isReady) reconnectClients();
        });
        client.on("reconnecting", reconnectClients);
        void client.connect().catch(reconnectClients);
      }
    },
    async close() {
      closed = true;
      clearTimeout(recoveryRetry);
      if (subscriber.isOpen) subscriber.destroy();
      if (publisher.isReady) await publisher.close();
      else if (publisher.isOpen) publisher.destroy();
    },
  };
}
