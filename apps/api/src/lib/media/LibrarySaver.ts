/**
 * Moves sterilized files into the media library under the configured naming
 * templates — `Movies/Title (Year)/Title (Year).mkv` or
 * `TV/Title (Year)/Season 01/Title - S01E01.mkv` by default.
 *
 * Every file lands atomically. It is first placed under a hidden temporary
 * name inside the destination directory, then renamed into place; a rename
 * within one directory is atomic, so the library never shows a half-written
 * file. Whatever was already at that name stays untouched until the final
 * rename replaces it, and a file that fails part-way leaves only its temp,
 * which is removed. A process killed mid-copy cannot remove it, so each temp
 * is reported through `onStaging` before it is created, for recovery to
 * remove on the next start.
 *
 * Files are placed one at a time, so a save that fails part-way (a full disk,
 * a cancel) keeps the files it placed before the failure: they are complete
 * and good. Each is reported through `onPlaced` as it lands, so the caller
 * can record it before the next one starts and the library never holds a
 * file that no download knows about.
 *
 * Removal is the reverse: `remove` deletes files the saver placed and then
 * the folders they leave empty, up to the library root but never the root
 * itself, so a title deleted from Findr is gone from storage too. Anything
 * else in those folders, such as a media server's artwork, keeps its folder.
 */

import { createReadStream, createWriteStream, type Stats } from "node:fs";
import { lstat, mkdir, rename, rm, rmdir, stat } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { MediaType } from "@findr/types/media";
import type { NamingSettings, PathsSettings } from "@findr/types/settings";
import { CancelledError, FatalDownloadError, throwIfCancelled } from "../pipeline/errors";

// ---------- Types ---------- //

/** The TMDB facts the naming templates draw on. */
export interface TitleNaming {
  title: string;
  /** Four-digit year, or empty when TMDB has none. */
  year: string;
}

/** A sterilized file ready to be saved. */
export interface SaveItem {
  /** Absolute path of the sterilized file. */
  source: string;
  /** Episodes the file holds; empty for movies. */
  episodes: number[];
}

export interface SaveRequest {
  mediaType: MediaType;
  naming: TitleNaming;
  /** Series only. */
  season: number | null;
  items: SaveItem[];
}

/** A file the saver put in the library, with the episodes it holds. */
export interface PlacedFile {
  path: string;
  /** Empty for movies. */
  episodes: number[];
}

/** Optional hooks for following and stopping a save. */
export interface SaveOptions {
  /**
   * Stops the save: a copy under way is abandoned and no further file is
   * placed. Files placed before it fired stay, and only a final rename
   * already under way when it fires can still land.
   */
  signal?: AbortSignal;
  /** Called with 0–1 across every item as bytes land. */
  onProgress?: (progress: number) => void;
  /**
   * Called as each file lands in the library, before the next is started,
   * including when a later file then fails. Recording the file here is what
   * keeps a part-way failure from leaving it unknown to every download.
   */
  onPlaced?: (file: PlacedFile) => void;
  /**
   * Called with each temporary file's path before it is created, so the
   * caller can record it and remove it after a crash, which is the one time
   * the saver cannot remove it itself.
   */
  onStaging?: (temporary: string) => void;
}

/** What `remove` did with each file it was given. */
export interface RemovalReport {
  /** Files deleted from storage. */
  removed: string[];
  /** Files already gone, as when deleted or moved by hand. */
  missing: string[];
  /** Paths left alone because they are not library files Findr saves. */
  skipped: string[];
  /** Files that could not be deleted, with the reason. */
  failed: Array<{ path: string; reason: string }>;
}

/** Ends the name of every temporary file the saver stages in the library. */
export const STAGING_SUFFIX = ".findr-partial";

/** Characters illegal on macOS, Linux or Windows filesystems. */
const ILLEGAL_CHARACTERS = /[<>:"/\\|?*\u0000-\u001f]+/g;

const EXTENSION = ".mkv";

/** Read and write in large chunks; library files run to gigabytes. */
const COPY_CHUNK_BYTES = 1024 * 1024;

// ---------- Saver ---------- //

export class LibrarySaver {
  constructor(
    private readonly paths: PathsSettings,
    private readonly templates: NamingSettings,
  ) {}

  /**
   * Saves every item, returning the final library paths in the same order.
   * On a failure it throws, and the items placed before it stay in the
   * library, each already passed to `onPlaced`.
   */
  public async save(request: SaveRequest, options: SaveOptions = {}): Promise<string[]> {
    const directory = this.destinationDirectory(request);
    await mkdir(directory, { recursive: true });

    // Weigh the items so progress runs across all of them
    const sizes = await Promise.all(request.items.map(async (item) => (await stat(item.source)).size));
    const total = Math.max(sizes.reduce((sum, size) => sum + size, 0), 1);
    let placed = 0;
    const report = (bytes: number) => {
      placed += bytes;
      options.onProgress?.(placed / total);
    };

    // Place each file atomically, reporting it the moment it lands; stop at
    // the first failure, or before the next file once the save is stopped
    const saved: string[] = [];
    for (const [index, item] of request.items.entries()) {
      if (options.signal) throwIfCancelled(options.signal);
      const target = join(directory, this.fileName(request, item) + EXTENSION);
      const moved = await this.placeAtomically(item.source, target, options.signal, report, options.onStaging);
      options.onPlaced?.({ path: target, episodes: item.episodes });
      if (moved) report(sizes[index] ?? 0);
      saved.push(target);
    }
    return saved;
  }

  // ---------- Removal ---------- //

  /**
   * Deletes library files the saver placed, then every folder that leaves
   * empty, stopping below the movies or series root. Only absolute paths to
   * Matroska files are touched, and only regular files: a path that names a
   * folder, a link or anything else is skipped. A file that cannot be deleted
   * is reported rather than thrown, so one stubborn file never strands the
   * rest.
   */
  public async remove(files: string[]): Promise<RemovalReport> {
    const report: RemovalReport = { removed: [], missing: [], skipped: [], failed: [] };

    for (const file of new Set(files)) {
      // Touch only what the saver could have written
      if (!isAbsolute(file) || extname(file) !== EXTENSION) {
        report.skipped.push(file);
        continue;
      }
      const path = resolve(file);

      // A regular file is deleted; a missing one needs nothing; anything else is left alone
      let entry: Stats;
      try {
        entry = await lstat(path);
      } catch (error) {
        if (this.isMissing(error)) {
          report.missing.push(path);
          await this.pruneFolders(path);
        } else {
          report.failed.push({ path, reason: error instanceof Error ? error.message : String(error) });
        }
        continue;
      }
      if (!entry.isFile()) {
        report.skipped.push(path);
        continue;
      }
      try {
        await rm(path);
        report.removed.push(path);
      } catch (error) {
        if (this.isMissing(error)) report.missing.push(path);
        else report.failed.push({ path, reason: error instanceof Error ? error.message : String(error) });
        continue;
      }
      await this.pruneFolders(path);
    }
    return report;
  }

  /**
   * Removes the folders above a deleted file while each is empty, stopping
   * below the library root it sits in. A file outside both roots, as when
   * they have moved since it was saved, keeps its folders.
   */
  private async pruneFolders(file: string): Promise<void> {
    const root = [this.paths.movies, this.paths.series]
      .filter((candidate) => candidate && isAbsolute(candidate))
      .map((candidate) => resolve(candidate))
      .find((candidate) => this.isInside(file, candidate));
    if (!root) return;

    // rmdir only ever removes an empty folder, so the first one with anything left stops the climb
    for (let folder = dirname(file); folder !== root && this.isInside(folder, root); folder = dirname(folder)) {
      try {
        await rmdir(folder);
      } catch (error) {
        if (!this.isMissing(error)) return;
      }
    }
  }

  /** Whether `path` lies strictly below `root`. */
  private isInside(path: string, root: string): boolean {
    const offset = relative(root, path);
    return offset !== "" && !offset.startsWith("..") && !isAbsolute(offset);
  }

  private isMissing(error: unknown): boolean {
    return error instanceof Error && "code" in error && error.code === "ENOENT";
  }

  // ---------- Paths ---------- //

  /** The folder a title's files go in, per the naming templates. */
  private destinationDirectory(request: SaveRequest): string {
    const values = { title: request.naming.title, year: request.naming.year };

    // Movies get one folder per title
    if (request.mediaType === "movie") {
      return join(this.requireRoot(this.paths.movies, "movies"), this.render(this.templates.movieFolder, values));
    }

    // Series nest a season folder under the show folder
    const season = this.pad(request.season ?? 0);
    return join(
      this.requireRoot(this.paths.series, "series"),
      this.render(this.templates.seriesFolder, values),
      this.render(this.templates.seasonFolder, { season }),
    );
  }

  /**
   * A file's base name. Multi-episode files render their episode token as a
   * range (`01-E02`), which the default template turns into `S01E01-E02` —
   * the form Plex and Jellyfin recognise.
   */
  private fileName(request: SaveRequest, item: SaveItem): string {
    const values = { title: request.naming.title, year: request.naming.year };
    if (request.mediaType === "movie") return this.render(this.templates.movieFile, values);

    const episode = item.episodes.map((number) => this.pad(number)).join("-E");
    return this.render(this.templates.seriesFile, { ...values, season: this.pad(request.season ?? 0), episode });
  }

  /** Fails the download when a library root has not been configured. */
  private requireRoot(root: string, name: string): string {
    if (!root) throw new FatalDownloadError(`The ${name} library directory is not configured — set it in Settings`);
    return root;
  }

  // ---------- Placement ---------- //

  /**
   * Moves `source` to `target` without ever exposing a partial file at
   * `target`. A same-filesystem move is a metadata-only rename; across
   * filesystems the bytes are copied to the temp name first, reporting each
   * chunk to `onBytes`. Returns true for a rename, false for a copy.
   */
  private async placeAtomically(
    source: string,
    target: string,
    signal: AbortSignal | undefined,
    onBytes: (bytes: number) => void,
    onStaging: ((temporary: string) => void) | undefined,
  ): Promise<boolean> {
    const temporary = join(target, "..", `.${Bun.randomUUIDv7()}${STAGING_SUFFIX}`);
    onStaging?.(temporary);

    try {
      // Stage the file under the temp name in the destination directory
      let moved = true;
      try {
        await rename(source, temporary);
      } catch (error) {
        if (!this.isCrossDevice(error)) throw error;
        await this.copy(source, temporary, signal, onBytes);
        moved = false;
      }

      // Swap it into place in one atomic step, unless the save was stopped meanwhile
      if (signal) throwIfCancelled(signal);
      await rename(temporary, target);
      return moved;
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }

  /** Copies a file chunk by chunk, so a long copy can be followed and stopped. */
  private async copy(
    source: string,
    destination: string,
    signal: AbortSignal | undefined,
    onBytes: (bytes: number) => void,
  ): Promise<void> {
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        onBytes(chunk.length);
        done(null, chunk);
      },
    });

    try {
      await pipeline(
        createReadStream(source, { highWaterMark: COPY_CHUNK_BYTES }),
        counter,
        createWriteStream(destination, { highWaterMark: COPY_CHUNK_BYTES }),
        { signal },
      );
    } catch (error) {
      if (signal?.aborted) throw new CancelledError();
      throw error;
    }
  }

  private isCrossDevice(error: unknown): boolean {
    return error instanceof Error && "code" in error && error.code === "EXDEV";
  }

  // ---------- Templates ---------- //

  /** Fills `{token}` placeholders and strips characters no filesystem allows. */
  private render(template: string, values: Record<string, string>): string {
    const filled = template.replace(/\{(\w+)\}/g, (_, key: string) => values[key] ?? "");
    const cleaned = filled.replace(ILLEGAL_CHARACTERS, "").replace(/\s+/g, " ").replace(/\(\s*\)/g, "").trim();
    return cleaned.replace(/[. ]+$/, "") || "Untitled";
  }

  private pad(value: number): string {
    return String(value).padStart(2, "0");
  }
}
