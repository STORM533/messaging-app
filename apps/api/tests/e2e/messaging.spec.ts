import { expect, test, type Page } from "@playwright/test";

async function signIn(
  page: Page,
  account: "alice" | "bob",
  origin: string,
  replacementName?: string,
) {
  await page.route(origin + "/auth/login", async (route) => {
    const login = await route.fetch({ maxRedirects: 0 });
    expect(login.status()).toBe(302);
    const headers = login.headers();
    const authorization = new URL(headers.location ?? "");
    expect(authorization.origin + authorization.pathname).toBe(
      "https://accounts.google.com/authorize",
    );
    const fixture = new URL(`/__e2e/authorize/${account}`, origin);
    fixture.search = authorization.search;
    await route.fulfill({
      response: login,
      headers: { ...headers, location: fixture.href },
    });
  });
  if (!replacementName) await page.goto("/");
  const [callback] = await Promise.all([
    page.waitForResponse(
      (response) => new URL(response.url()).pathname === "/auth/callback",
      { timeout: 10_000 },
    ),
    replacementName
      ? page.goto("/auth/login")
      : page.getByRole("link", { name: "Continue with Google" }).click(),
  ]);
  expect(callback.status()).toBe(303);
  await expect(
    page.getByText(
      replacementName ??
        (account === "alice" ? "Alice Fixture" : "Bob Fixture"),
      {
        exact: true,
      },
    ),
  ).toBeVisible();
}

async function send(page: Page, body: string) {
  await page.getByRole("textbox", { name: "Message" }).fill(body);
  await page.getByRole("button", { name: "Send", exact: true }).click();
}

test("signs in through the OIDC callback and delivers a persistent chat message", async ({
  browser,
  page,
  baseURL,
}) => {
  if (!baseURL) throw new Error("Playwright baseURL is required");
  const peer = await browser.newContext({ baseURL });
  try {
    const bob = await peer.newPage();
    // Chromium can keep an established WebSocket open in offline mode.
    // Explicitly close it after disabling the peer's network.
    await bob.addInitScript(() => {
      const NativeSocket = window.WebSocket;
      window.WebSocket = class extends NativeSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols);
          window.addEventListener("test-drop-transport", () => this.close(), {
            once: true,
          });
        }
      };
    });
    await signIn(bob, "bob", baseURL);
    await expect(bob.getByText("No conversations yet.")).toBeVisible();
    const recipient = "Bob Messaging Fixture";
    await bob.getByRole("button", { name: "Account" }).click();
    await bob
      .getByRole("textbox", { name: "Display name", exact: true })
      .fill(recipient);
    await bob.getByRole("button", { name: "Save name" }).click();
    await expect(bob.getByText(recipient, { exact: true })).toBeVisible();
    await bob.reload();
    await expect(bob.getByText(recipient, { exact: true })).toBeVisible();

    await signIn(page, "alice", baseURL);
    await page.getByRole("button", { name: "New chat" }).click();
    await page
      .getByRole("textbox", { name: "Recipient display name" })
      .fill(recipient.toUpperCase());
    await page.getByRole("button", { name: "Create chat" }).click();
    await expect(
      page.getByRole("heading", { name: recipient, exact: false }),
    ).toBeVisible();

    const message = "A persistent browser message";
    await send(page, message);
    const bobChat = bob.getByRole("button", { name: /Alice Fixture/ });
    await expect(bobChat.getByLabel("1 unread")).toBeVisible();
    await bobChat.click();
    const timeline = bob.getByRole("log", { name: "Messages" });
    await expect(timeline.getByText(message)).toBeVisible();
    const followup = "A live follow-up";
    await send(page, followup);
    await expect(timeline.getByText(followup)).toBeVisible();

    await bob.setViewportSize({ width: 390, height: 844 });
    await bob.reload();
    const drawer = bob.getByRole("button", {
      name: "Conversations",
      exact: true,
    });
    await drawer.focus();
    await drawer.press("Enter");
    const drawerHeading = bob.getByRole("heading", { name: "Conversations" });
    await expect(drawerHeading).toBeFocused();
    await bob.keyboard.press("Escape");
    await expect(drawer).toBeFocused();
    await expect(drawer).toHaveAttribute("aria-expanded", "false");
    await drawer.press("Enter");
    await bob.getByRole("button", { name: /Alice Fixture/ }).click();
    await expect(
      bob.getByRole("log", { name: "Messages" }).getByText(message),
    ).toHaveCount(1);
    await expect(
      bob.getByRole("textbox", { name: "Message" }),
    ).toBeInViewport();

    await bob
      .getByRole("listitem")
      .filter({ hasText: followup })
      .getByRole("button", { name: /Report message from Alice Fixture/ })
      .click();
    await bob
      .getByRole("combobox", { name: "Reason" })
      .selectOption("harassment");
    await bob.getByRole("button", { name: "Submit report" }).click();
    await expect(bob.getByText("Report submitted.")).toBeVisible();
    await bob.getByRole("button", { name: "People" }).click();
    await bob.getByRole("button", { name: "Block", exact: true }).click();
    await bob.getByRole("button", { name: "Confirm block" }).click();
    await expect(
      bob.getByRole("textbox", { name: "Message" }),
    ).not.toBeEditable();
    await expect(
      page.getByText("Sending is unavailable in this chat."),
    ).toBeVisible();
    await expect(
      page.getByRole("textbox", { name: "Message" }),
    ).not.toBeEditable();
    await expect(timeline.getByText(message)).toBeVisible();
    await expect(bob.getByText("Presence hidden")).toHaveCount(2);
    await bob.getByRole("button", { name: "Unblock" }).click();
    await bob.getByRole("button", { name: "Close", exact: true }).click();
    await expect(page.getByRole("textbox", { name: "Message" })).toBeEditable();
    const afterUnblock = "A new message after unblocking";
    await send(page, afterUnblock);
    await expect(timeline.getByText(afterUnblock)).toBeVisible();

    const authored = page
      .getByRole("log")
      .getByRole("listitem")
      .filter({ hasText: afterUnblock });
    const edit = authored.getByRole("button", { name: "Edit", exact: true });
    await edit.click();
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(timeline.getByText(afterUnblock)).toBeVisible();
    await edit.click();
    const changed = "Corrected by Alice";
    await page
      .getByRole("textbox", { name: "Message text", exact: true })
      .fill(changed);
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(timeline.getByText(changed)).toBeVisible();
    await expect(timeline.getByText("Edited", { exact: true })).toBeVisible();
    await expect(
      timeline.getByRole("button", { name: "Edit", exact: true }),
    ).toHaveCount(0);

    // Close the peer's transport and revise an older message behind its cursor.
    await peer.setOffline(true);
    await bob.evaluate(() =>
      window.dispatchEvent(new Event("test-drop-transport")),
    );
    await expect(
      bob.getByRole("textbox", { name: "Message", exact: true }),
    ).not.toBeEditable();
    const original = page
      .getByRole("log")
      .getByRole("listitem")
      .filter({ hasText: message });
    await original.getByRole("button", { name: "Delete", exact: true }).click();
    await page.getByRole("button", { name: "Confirm delete" }).click();
    await expect(
      page.getByText("Message deleted", { exact: true }),
    ).toBeVisible();
    await peer.setOffline(false);
    await expect(
      timeline.getByText("Message deleted", { exact: true }),
    ).toBeVisible({ timeout: 15000 });
    await expect(timeline.getByText(message)).toHaveCount(0);
    await expect(timeline.getByText(changed)).toHaveCount(1);

    let finishLogout!: () => void;
    const pendingLogout = new Promise<void>((resolve) => {
      finishLogout = resolve;
    });
    await bob.route("**/auth/logout", async (route) => {
      await pendingLogout;
      await route.continue();
    });
    const revoked = bob.waitForResponse(
      (response) => new URL(response.url()).pathname === "/auth/logout",
    );
    try {
      await bob.getByRole("button", { name: "Account" }).click();
      await bob.getByRole("button", { name: "Sign out" }).click();
      await expect(
        bob.getByRole("heading", { name: "Chats that stay.", exact: true }),
      ).toBeVisible();
      await expect(bob.getByRole("textbox", { name: "Message" })).toHaveCount(
        0,
      );
    } finally {
      finishLogout();
    }
    expect((await revoked).status()).toBe(204);
    await bob.reload();
    await expect(
      bob.getByRole("link", { name: "Continue with Google" }),
    ).toBeVisible();
    // Login in a second tab replaces the shared cookie. The first tab must
    // dispose its old account and composer before any further action.
    const secondTab = await page.context().newPage();
    await signIn(secondTab, "bob", baseURL, recipient);
    await expect(
      page.getByRole("link", { name: "Continue with Google" }),
    ).toBeVisible();
    await expect(page.getByRole("textbox", { name: "Message" })).toHaveCount(0);
    await expect(page.getByText("Alice Fixture", { exact: true })).toHaveCount(
      0,
    );
    await secondTab.close();
  } finally {
    await peer.close();
  }
});

test("creates, joins, messages and expires a temporary guest room", async ({
  browser,
  page,
  baseURL,
}) => {
  if (!baseURL) throw new Error("Playwright baseURL is required");
  const peer = await browser.newContext({
    baseURL,
    viewport: { width: 390, height: 844 },
  });
  try {
    await page.goto("/");
    await page.getByRole("button", { name: "Guest rooms" }).click();
    await page.getByRole("button", { name: "Create room" }).click();
    const heading = page.getByRole("heading", { name: /^Room [A-Z2-7]{8}$/ });
    await expect(heading).toBeVisible();
    const code = (await heading.innerText()).slice(5);

    await page
      .context()
      .grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.getByRole("button", { name: "Copy invite" }).click();
    const copied = page.getByText("Invite link copied.", { exact: true });
    await expect(copied).toBeVisible();
    const invite = await page.evaluate(() => navigator.clipboard.readText());
    const address = new URL(invite);
    expect(address.origin).toBe(new URL(baseURL).origin);
    expect(address.searchParams.get("room")).toBe(code);

    const guest = await peer.newPage();
    await guest.goto(invite);
    await expect(guest.getByRole("textbox", { name: "Room code" })).toHaveValue(
      code,
    );
    await guest.getByRole("button", { name: "Join room" }).click();
    await expect(
      guest.getByRole("heading", { name: "Room " + code }),
    ).toBeVisible();
    await expect(
      guest.getByRole("textbox", { name: "Message" }),
    ).toBeInViewport();

    const timer = guest.getByRole("timer", { name: "Time remaining" });
    await expect(timer).toHaveText(/^\d+:\d{2}$/);
    const timeAtJoin = await timer.innerText();

    const guestControl = page.getByRole("button", {
      name: /^Remove .+ 2$/,
    });
    await expect(guestControl).toBeVisible();
    const guestName = (await guestControl.getAttribute("aria-label"))?.slice(7);
    expect(guestName).toMatch(/\S+ \S+ 2$/);
    await send(guest, "Hello from the named guest");
    await expect(
      page.getByRole("log", { name: "Messages" }).getByText(guestName ?? "", {
        exact: true,
      }),
    ).toBeVisible();

    const message = "A temporary browser message";
    await send(page, message);
    await expect(
      guest.getByRole("log", { name: "Messages" }).getByText(message),
    ).toBeVisible();
    await expect(timer).not.toHaveText(timeAtJoin);
    await expect(copied).toHaveCount(0, { timeout: 6_500 });
    await expect(guest.getByText("This room has expired.")).toBeVisible({
      timeout: 15_000,
    });
    await expect(page.getByText("This room has expired.")).toBeVisible({
      timeout: 15_000,
    });
  } finally {
    await peer.close();
  }
});
