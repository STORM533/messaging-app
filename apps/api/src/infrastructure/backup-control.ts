import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";
import { join } from "node:path";

export class BackupUnavailable extends Error {}

export class BackupControl {
  private activeWrites = 0;

  constructor(private readonly directory?: string) {}

  private generation(): string | null {
    if (!this.directory) throw new BackupUnavailable();
    const path = join(this.directory, "pause");
    let fd: number;
    try {
      fd = openSync(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        // Only an absent marker in an existing control directory means open.
        if (lstatSync(this.directory, { throwIfNoEntry: false })?.isDirectory())
          return null;
      }
      throw new BackupUnavailable();
    }

    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || (stat.size !== 32 && stat.size !== 33))
        throw new BackupUnavailable();
      const bytes = Buffer.alloc(34);
      const size = readSync(fd, bytes);
      const value = bytes.toString("latin1", 0, size);
      if (size !== stat.size || !/^[0-9a-f]{32}\n?$/.test(value))
        throw new BackupUnavailable();
      return value.slice(0, 32);
    } finally {
      closeSync(fd);
    }
  }

  status() {
    try {
      return { generation: this.generation(), activeWrites: this.activeWrites };
    } catch {
      throw new BackupUnavailable();
    }
  }

  guard<Args extends unknown[], Result>(
    write: (...args: Args) => Promise<Result>,
  ): (...args: Args) => Promise<Result> {
    if (this.directory === undefined) return write;
    return async (...args) => {
      // No event-loop yield between observing the marker and counting admission.
      if (this.status().generation !== null) throw new BackupUnavailable();
      this.activeWrites++;
      try {
        return await write(...args);
      } finally {
        this.activeWrites--;
      }
    };
  }
}
