import exec from "k6/execution";
import { Counter, Trend } from "k6/metrics";
import { WebSocket } from "k6/websockets";

const pairs = JSON.parse(open("./pairs.json"));
if (![2, 16].includes(pairs.length)) throw new Error("Unexpected fixture size");
const rounds = 16;
const expected = pairs.length * rounds;
const ready = new Counter("warm_pairs");
const sent = new Counter("measured_sends");
const complete = new Counter("matched_deliveries");
const errors = new Counter("pair_errors");
const ackTime = new Trend("sender_ack_ms", true);
const receiveTime = new Trend("receiver_delivery_ms", true);

export const options = {
  scenarios: {
    chat: {
      executor: "per-vu-iterations",
      vus: pairs.length,
      iterations: 1,
      maxDuration: "35s",
    },
  },
  thresholds: {
    warm_pairs: [`count==${pairs.length}`],
    measured_sends: [`count==${expected}`],
    matched_deliveries: [`count==${expected}`],
    pair_errors: ["count==0"],
  },
  summaryTrendStats: ["count", "med", "p(95)", "p(99)", "max"],
};

export default function () {
  const pair = pairs[exec.vu.idInTest - 1];
  const sockets = {};
  const pending = new Map();
  const timers = [];
  const start = exec.scenario.startTime + 8000;
  let connected = 0;
  let warmed = false;
  let finished = false;
  let matched = 0;
  errors.add(0);

  function finish(reason) {
    if (finished) return;
    finished = true;
    if (reason) {
      errors.add(1, { reason });
      console.error(`Pair ${exec.vu.idInTest} failed during ${reason}`);
    }
    for (const timer of timers) clearTimeout(timer);
    for (const socket of Object.values(sockets)) socket.close();
  }

  function send(round) {
    const clientMsgId = `pair-${exec.vu.idInTest}-${round}`;
    const message = {
      chatId: pair.chatId,
      clientMsgId,
      body: "local rehearsal",
    };
    pending.set(clientMsgId, { started: Date.now(), round });
    sockets.sender.send("42/chat," + JSON.stringify(["message:send", message]));
    if (round) sent.add(1);
  }

  function onEvent(role, data) {
    const [name, message] = JSON.parse(data);
    if (name === "error") return finish("application");
    const ack = role === "sender" && name === "message:ack";
    const delivery = role === "receiver" && name === "message:new";
    if (!ack && !delivery) return;
    const record = pending.get(message.clientMsgId);
    if (!record) return finish("unexpected_message");
    const id = ack ? message.serverId : message.id;
    if (!/^[0-9a-f]{24}$/.test(id) || (record.id && id !== record.id))
      return finish("server_id");
    if (
      delivery &&
      (message.chatId !== pair.chatId || message.senderId !== pair.sender.id)
    )
      return finish("receiver_payload");
    const field = ack ? "ack" : "delivery";
    if (record[field] !== undefined) return finish("duplicate_event");
    record.id = id;
    record[field] = Date.now() - record.started;
    if (record.ack === undefined || record.delivery === undefined) return;
    pending.delete(message.clientMsgId);
    if (record.round === 0) {
      warmed = true;
      ready.add(1);
    } else {
      ackTime.add(record.ack);
      receiveTime.add(record.delivery);
      complete.add(1);
      if (++matched === rounds) finish();
    }
  }

  for (const role of ["sender", "receiver"]) {
    const socket = new WebSocket(
      "ws://nginx:8080/socket.io/?EIO=4&transport=websocket",
      null,
      {
        headers: { Origin: "http://localhost" },
      },
    );
    sockets[role] = socket;
    socket.onmessage = ({ data }) => {
      if (finished) return;
      if (data === "2") socket.send("3");
      else if (data.startsWith("0"))
        socket.send("40/chat," + JSON.stringify({ token: pair[role].token }));
      else if (data.startsWith("40/chat,")) {
        if (++connected === 2) send(0);
      } else if (data.startsWith("42/chat,")) onEvent(role, data.slice(8));
      else if (data.startsWith("44/chat,")) finish("namespace");
    };
    socket.onerror = () => finish("transport");
    socket.onclose = () => finish("disconnect");
  }
  for (let round = 1; round <= rounds; round++) {
    timers.push(
      setTimeout(
        () => {
          if (!warmed) return finish("warmup");
          send(round);
        },
        Math.max(0, start + (round - 1) * 1000 - Date.now()),
      ),
    );
  }
  timers.push(
    setTimeout(
      () => finish("deadline"),
      Math.max(0, start + rounds * 1000 + 4000 - Date.now()),
    ),
  );
}
