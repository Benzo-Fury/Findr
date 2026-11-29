/**
 * Test double for a library on its own, nearly full disk. While installed,
 * moving a file into the library from anywhere else fails with `EXDEV`, as
 * it does when the library is another filesystem or another container mount,
 * so the saver falls back to copying; and once a set number of files have
 * been written into the library, every further write fails with `ENOSPC`, as
 * the kernel reports a full disk. The temp file is really created first, so
 * tests see what the saver leaves behind.
 */

import { spyOn } from "bun:test";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { relative, resolve } from "node:path";

/** The spies `install` sets up, restored together. */
type Spies = [ReturnType<typeof spyOn>, ReturnType<typeof spyOn>];

export class FullLibraryDisk {
  private readonly realRename = fsp.rename;
  private readonly realCreateWriteStream = fs.createWriteStream;
  private spies: Spies | null = null;
  private written = 0;

  /**
   * `library` is the folder that counts as the full disk; `room` is how many
   * files can still be written to it before it fills up.
   */
  constructor(
    private readonly library: string,
    private readonly room: number,
  ) {}

  /** Starts intercepting renames and writes. Call `restore` when done. */
  public install(): this {
    const rename = spyOn(fsp, "rename").mockImplementation(async (from, to) => {
      // Crossing into the library from another disk cannot be a rename
      if (this.inLibrary(String(to)) && !this.inLibrary(String(from))) {
        throw Object.assign(new Error(`EXDEV: cross-device link not permitted, rename '${from}' -> '${to}'`), { code: "EXDEV" });
      }
      return this.realRename(from, to);
    });

    const createWriteStream = spyOn(fs, "createWriteStream").mockImplementation((path, options) => {
      const stream = this.realCreateWriteStream(path, options);
      if (!this.inLibrary(String(path))) return stream;

      // Files past the room left get their temp created, then fail on the first write
      this.written += 1;
      if (this.written > this.room) {
        stream._write = (_chunk, _encoding, callback) => {
          callback(Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC", syscall: "write" }));
        };
      }
      return stream;
    });

    this.spies = [rename, createWriteStream];
    return this;
  }

  /** Puts the real filesystem calls back. */
  public restore(): void {
    for (const spy of this.spies ?? []) spy.mockRestore();
    this.spies = null;
  }

  private inLibrary(path: string): boolean {
    const offset = relative(resolve(this.library), resolve(path));
    return offset !== "" && !offset.startsWith("..");
  }
}
