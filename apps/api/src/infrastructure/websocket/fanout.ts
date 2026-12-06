import { createAdapter } from "@socket.io/redis-adapter";
import type { RedisClientType } from "redis";
import type { Server, Socket } from "socket.io";

type BufferListener = (message: Buffer, channel: Buffer) => void;

export function createRealtimeFanout(redis: RedisClientType) {
  const publisher = redis.duplicate({ commandsQueueMaxLength: 256 });
  const subscriber = redis.duplicate({ commandsQueueMaxLength: 32 });
  const connections = new Set<Socket["conn"]>();
  const subscriptions: Array<() => Promise<void>> = [];
  let subscribed = false;
  let subscribing = false;
  let closed = false;

  const isReady = () =>
    !closed && subscribed && publisher.isReady && subscriber.isReady;

  function reconnectClients() {
    // Engine.IO transport closure lets the client reconnect and request history.
    for (const connection of connections) connection.close(true);
  }

  function subscribe() {
    if (closed || subscribed || subscribing || !subscriber.isReady) return;
    subscribing = true;
    void Promise.all(subscriptions.map((operation) => operation())).then(
      () => {
        subscribing = false;
        subscribed = true;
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
        void publisher.publish(channel, message).catch(reconnectClients);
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
    attach(io: Server) {
      io.engine.on("connection", (connection: Socket["conn"]) => {
        connections.add(connection);
        connection.once("close", () => connections.delete(connection));
      });
      io.adapter(
        createAdapter(pub, sub, { publishOnSpecificResponseChannel: true }),
      );
      subscriber.on("ready", subscribe);
      for (const client of [publisher, subscriber]) {
        client.on("error", () => {
          if (!client.isReady) reconnectClients();
        });
        client.on("reconnecting", reconnectClients);
        void client.connect().catch(reconnectClients);
      }
    },
    async close() {
      closed = true;
      if (subscriber.isOpen) subscriber.destroy();
      if (publisher.isReady) await publisher.close();
      else if (publisher.isOpen) publisher.destroy();
    },
  };
}
