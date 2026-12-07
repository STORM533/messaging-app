import exec from "k6/execution";
import { SharedArray } from "k6/data";
import { Counter } from "k6/metrics";
import { WebSocket } from "k6/websockets";

const target = Number(__ENV.STAGE);
if (![250, 1000, 2500, 5000].includes(target)) throw new Error("Unknown stage");
const credentials = new SharedArray("accounts", () =>
  JSON.parse(open("./accounts.json")),
);
const admitted = new Counter("chat_authenticated");
const retained = new Counter("chat_held");
const errors = new Counter("chat_errors");
const producers = 10;
const rampMs = Math.ceil(target / 80) * 1000;
export const options = {
  scenarios: {
    hold: {
      executor: "per-vu-iterations",
      vus: producers,
      iterations: 1,
      maxDuration: "155s",
      gracefulStop: "0s",
    },
  },
  thresholds: {
    chat_authenticated: [`count==${target}`],
    chat_held: [`count==${target}`],
    chat_errors: ["count==0"],
  },
};

export default function () {
  const deadline = exec.scenario.startTime + 2000 + rampMs + 5000;
  const release = deadline + 65000;
  const sockets = [];
  const verified = new Set();
  let closing = false;
  errors.add(0);

  function connect(index) {
    const socket = new WebSocket(
      "ws://nginx:8080/socket.io/?EIO=4&transport=websocket",
      null,
      {
        headers: { Origin: "http://localhost" },
      },
    );
    sockets.push(socket);
    socket.onmessage = ({ data }) => {
      if (data === "2") socket.send("3");
      else if (data.startsWith("0"))
        socket.send("40/chat," + JSON.stringify({ token: credentials[index] }));
      else if (data.startsWith("40/chat,")) {
        if (
          verified.has(socket) ||
          !JSON.parse(data.slice(8)).sid ||
          Date.now() > deadline
        )
          return exec.test.abort("Invalid or late namespace acknowledgement");
        verified.add(socket);
        admitted.add(1);
      } else if (data.startsWith("44/chat,"))
        exec.test.abort("Namespace rejected a fixture");
    };
    socket.onerror = () => {
      errors.add(1);
      exec.test.abort("Transport failure");
    };
    socket.onclose = () => {
      if (!closing) {
        errors.add(1);
        exec.test.abort("Early disconnect");
      }
    };
  }

  for (let i = exec.vu.idInTest - 1; i < target; i += producers) {
    const openAt = exec.scenario.startTime + 2000 + Math.floor((i * 1000) / 80);
    setTimeout(() => connect(i), Math.max(0, openAt - Date.now()));
  }
  setTimeout(
    () => {
      if (verified.size !== target / producers)
        exec.test.abort("Incomplete namespace admissions");
    },
    Math.max(0, deadline - Date.now()),
  );
  setTimeout(
    () => {
      closing = true;
      retained.add(verified.size);
      for (const socket of sockets) socket.close();
    },
    Math.max(0, release - Date.now()),
  );
}
