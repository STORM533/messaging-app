import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import mongoose from "mongoose";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { createApp } from "../../src/app.js";
import { BackupControl } from "../../src/infrastructure/backup-control.js";
import { createAppTokens } from "../../src/modules/auth/tokens.js";

it("drains an admitted callback and rejects new callbacks before consuming state", async () => {
  const directory = mkdtempSync(join(tmpdir(), "messaging-backup-"));
  const marker = join(directory, "pause");
  const generation = "abcdef0123456789".repeat(2);
  const mongo = mongoose.createConnection();
  let release!: (value: null) => void;
  const blocked = new Promise<null>((resolve) => {
    release = resolve;
  });
  const getDel = vi.fn(() => blocked);
  const origin = "http://localhost";
  const app = createApp({
    backup: new BackupControl(directory),
    auth: {
      callback: new URL("/auth/callback", origin),
      configuration: async () => {
        throw new Error("Unused provider");
      },
      tokens: createAppTokens(origin, new Uint8Array(32)),
      mongo,
      redis: { set: vi.fn(), getDel },
    },
    isReady: async () => true,
    writeRequestLog() {},
  });
  const callback = () =>
    request(app)
      .get("/auth/callback?state=" + "a".repeat(43))
      .set("Cookie", "__Host-messaging-oidc=" + "b".repeat(43));
  const status = () => request(app).get("/internal/backup-status");
  try {
    const pending = callback()
      .expect(400)
      .then(() => {});
    await vi.waitFor(() => expect(getDel).toHaveBeenCalledTimes(1));
    writeFileSync(marker, generation + "\n");
    await status().expect(200, { generation, activeWrites: 1 });
    await callback().expect(503, { status: "unavailable" });
    expect(getDel).toHaveBeenCalledTimes(1);
    release(null);
    await pending;
    await status().expect(200, { generation, activeWrites: 0 });

    writeFileSync(marker, "malformed");
    await status().expect(503);
    await callback().expect(503);
    expect(getDel).toHaveBeenCalledTimes(1);

    unlinkSync(marker);
    await status().expect(200, { generation: null, activeWrites: 0 });
    await callback().expect(400);
    expect(getDel).toHaveBeenCalledTimes(2);
  } finally {
    release(null);
    rmSync(directory, { recursive: true, force: true });
    await mongo.destroy();
  }
});
