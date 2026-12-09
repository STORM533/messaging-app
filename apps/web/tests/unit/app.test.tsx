import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it } from "vitest";
import { App } from "../../src/App";

it("keeps guest rooms accessible from the signed-out chat screen", async () => {
  render(<App />);
  expect(
    screen.getByRole("heading", { name: "Chats that stay.", level: 1 }),
  ).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "Guest rooms" }));
  expect(
    screen.getByRole("heading", { name: "Guest rooms", level: 1 }),
  ).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Create room" })).toBeEnabled();
  expect(screen.getByRole("button", { name: "Join room" })).toBeDisabled();
  await userEvent.type(
    screen.getByRole("textbox", { name: "Room code" }),
    "abcd2345",
  );
  expect(screen.getByRole("button", { name: "Join room" })).toBeEnabled();
});
