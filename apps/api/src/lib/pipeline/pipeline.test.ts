/**
 * End-to-end tests of the download pipeline: TMDB and Prowlarr are mocked at
 * the HTTP layer, the torrent client is an in-memory fake that writes a real
 * Matroska fixture, and sterilizing runs the real ffmpeg.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { migrateAuth } from "../auth/client";
import { database } from "../db/client";
import { Attempt } from "../db/models/Attempt";
import { Candidate } from "../db/models/Candidate";
import { Download } from "../db/models/Download";
import { Episode } from "../db/models/Episode";
import { SettingsStore } from "../db/models/SettingsStore";
import { Title } from "../db/models/Title";
import type { AddOptions, Downloader, TorrentFile, TorrentInput, TorrentStatus } from "../downloader/Downloader";
import { AttemptRunner } from "./AttemptRunner";
import DownloadQueue from "./DownloadQueue";
import { DownloadRunner } from "./DownloadRunner";
import { ReleaseParser } from "../releases/ReleaseParser";
import { DiskSpace, type Volume, type VolumeProbe } from "./DiskSpace";
import { DiskFullError, FatalDownloadError, SuspendedError } from "./errors";
import SeasonFollower from "./SeasonFollower";
import VpnGuard from "../vpn/VpnGuard";

const hasTools = Bun.which("ffmpeg") !== null && Bun.which("ffprobe") !== null;
const GB = 1024 ** 3;

// ---------- Fixtures ---------- //

let root: string;
let fixture: string;
const realFetch = globalThis.fetch;

/** What each fake torrent contains, keyed by the info hash in its magnet. */
const TORRENTS: Record<string, Array<[string, number]>> = {
  "matrix-malware": [["The.Matrix.1999.1080p.WEB-DL/The.Matrix.mkv", 4 * GB], ["The.Matrix.1999.1080p.WEB-DL/Codec.exe", 1000]],
  "matrix-good": [["The.Matrix.1999.1080p/The.Matrix.1999.1080p.mkv", 4 * GB], ["The.Matrix.1999.1080p/sample.mkv", 1000]],
  "matrix-old": [["The.Matrix.1999.720p.mkv", 2 * GB]],
  "matrix-cam": [["The.Matrix.1999.CAM.mkv", 2 * GB]],
  "show-pack": [["Show.S01/Show.S01E01.mkv", GB], ["Show.S01/Show.S01E02.mkv", GB]],
  "show-e01": [["Show.S01E01.1080p.mkv", GB]],
  "show-e02": [["Show.S01E02.1080p.mkv", GB]],
  "show-e04": [["Show.S01E04.1080p.mkv", GB]],
};

/** A Prowlarr release pointing at one of the fake torrents. */
function release(title: string, hash: string, sizeGB: number, seeders = 100) {
  return {
    title,
    size: sizeGB * GB,
    seeders,
    leechers: 1,
    indexer: "Fake",
    protocol: "torrent",
    magnetUrl: `magnet:?xt=urn:btih:${hash}`,
  };
}

/** Prowlarr search results by exact query string. */
const SEARCHES: Record<string, unknown[]> = {
  "{ImdbId:tt0133093}": [
    // The malicious release outranks the good one: better source, codec and seeding
    release("The.Matrix.1999.1080p.WEB-DL.x265-FLUX", "matrix-malware", 4, 900),
    release("The.Matrix.1999.1080p.WEBRip.x264-GRP", "matrix-good", 4, 400),
    release("The.Matrix.1999.CAM.x264", "matrix-cam", 2, 999),
  ],
  "{TvdbId:555} {Season:1}": [release("Show.S01.1080p.WEB-DL.x265-GRP", "show-pack", 2)],
  "{TvdbId:555} {Season:1} {Episode:1}": [release("Show.S01E01.1080p.WEB-DL.x265-GRP", "show-e01", 1)],
  "{TvdbId:555} {Season:1} {Episode:2}": [release("Show.S01E02.1080p.WEB-DL.x265-GRP", "show-e02", 1)],
  "{TvdbId:555} {Season:1} {Episode:4}": [release("Show.S01E04.1080p.WEB-DL.x265-GRP", "show-e04", 1)],
};

/** TMDB responses by path. Episode 3 has aired but no release exists; episode 4 is unaired. */
const TMDB_PATHS: Record<string, unknown> = {
  "/3/movie/603": { title: "The Matrix", release_date: "1999-03-31", overview: "A hacker.", external_ids: { imdb_id: "tt0133093" } },
  "/3/tv/100": { name: "Show", first_air_date: "2020-01-01", overview: "A show.", external_ids: { imdb_id: "tt100", tvdb_id: 555 } },
  "/3/tv/100/season/1": {
    episodes: [
      { episode_number: 1, air_date: "2020-01-01" },
      { episode_number: 2, air_date: "2020-01-08" },
      { episode_number: 3, air_date: "2020-01-15" },
      { episode_number: 4, air_date: "2999-01-01" },
    ],
  },
};

/** Serves TMDB and Prowlarr from the tables above. */
function mockNetwork(): void {
  globalThis.fetch = Object.assign(
    async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname === "api.themoviedb.org") {
        const body = TMDB_PATHS[url.pathname];
        return body ? Response.json(body) : new Response("not found", { status: 404 });
      }
      if (url.pathname === "/api/v1/search") return Response.json(SEARCHES[url.searchParams.get("query") ?? ""] ?? []);
      return new Response("unexpected", { status: 500 });
    },
    { preconnect: realFetch.preconnect },
  );
}

// ---------- Fake downloader ---------- //

/**
 * Serves the file lists in `TORRENTS` and "downloads" by copying the fixture
 * into place for each selected video. `hang` keeps transfers going forever;
 * `freeze` makes status polls never return, like a wedged client;
 * `unavailable` makes every add fail as if the client were down. After
 * `disconnect()`, polling a torrent throws as the real client does, until the
 * next add starts a fresh client. A hanging transfer leaves a partial file,
 * and `resumedFrom` records every add that found files already in its directory.
 */
class FakeDownloader implements Downloader {
  public hang = false;
  public freeze = false;
  public unavailable = false;
  public suspended: string | null = null;
  /** Thrown by `start`, as when writing the payload fails. */
  public writeError: Error | null = null;
  /** Handles whose files were requested. */
  public readonly startedHandles: string[] = [];
  public readonly resumedFrom: string[] = [];
  public readonly live = new Map<string, { hash: string; directory: string; tag: string; started: boolean }>();
  private next = 0;

  public async add(input: TorrentInput, options: AddOptions): Promise<string> {
    if (this.unavailable) throw new FatalDownloadError("The torrent client is unavailable");
    VpnGuard.getInstance().assertAllowed();
    this.suspended = null;
    const hash = input.kind === "magnet" ? (input.uri.split("btih:")[1] ?? "") : "file";
    const handle = `h${this.next++}`;
    const kept = await readdir(options.directory, { recursive: true }).catch(() => []);
    if (kept.length > 0) this.resumedFrom.push(options.directory);
    this.live.set(handle, { hash, directory: options.directory, tag: options.tag, started: false });
    return handle;
  }

  public async files(handle: string): Promise<TorrentFile[] | null> {
    if (this.suspended) throw new SuspendedError(this.suspended);
    const torrent = this.live.get(handle);
    return (TORRENTS[torrent?.hash ?? ""] ?? []).map(([path, sizeBytes], index) => ({ index, path, sizeBytes }));
  }

  public async start(handle: string, indexes: number[]): Promise<void> {
    const torrent = this.live.get(handle);
    const files = (await this.files(handle)) ?? [];
    if (!torrent) return;
    torrent.started = true;
    this.startedHandles.push(handle);
    if (this.writeError) throw this.writeError;

    // Materialise each selected file as a real, playable Matroska file, or
    // only a partial one while transfers hang
    for (const file of files.filter((entry) => indexes.includes(entry.index))) {
      const target = join(torrent.directory, file.path);
      await mkdir(dirname(target), { recursive: true });
      if (this.hang) await Bun.write(target, "partial");
      else await copyFile(fixture, target);
    }
  }

  public async status(handle: string): Promise<TorrentStatus | null> {
    if (this.suspended) throw new SuspendedError(this.suspended);
    if (!this.live.has(handle)) return null;
    if (this.freeze) return new Promise(() => {});
    return this.hang
      ? { state: "downloading", downloadedBytes: Date.now(), totalBytes: GB, progress: 0.5, speedBytesPerSecond: 1, peers: 1 }
      : { state: "complete", downloadedBytes: GB, totalBytes: GB, progress: 1, speedBytesPerSecond: 0, peers: 1 };
  }

  public async stop(): Promise<void> {}

  public async remove(handle: string): Promise<void> {
    this.live.delete(handle);
  }

  public async managed(): Promise<Map<string, string>> {
    return new Map([...this.live.entries()].map(([handle, torrent]) => [torrent.tag, handle]));
  }

  public async disconnect(reason: string): Promise<void> {
    this.suspended = reason;
  }
}

// ---------- Disk ---------- //

/**
 * One disk of a chosen size for downloads and library alike. Workspaces are
 * counted as empty, which is what they hold when an attempt is checked.
 */
class FakeDisk implements VolumeProbe {
  public freeBytes = 1000 * GB;

  public async volume(): Promise<Volume> {
    return { device: 1, freeBytes: this.freeBytes };
  }

  public async allocated(): Promise<number> {
    return 0;
  }
}

let disk: FakeDisk;
let space: DiskSpace;

// ---------- Harness ---------- //

beforeAll(async () => {
  await migrateAuth();
  root = await mkdtemp(join(tmpdir(), "findr-pipeline-"));
  fixture = join(root, "fixture.mkv");
  if (hasTools) {
    await Bun.$`ffmpeg -loglevel error -y -f lavfi -i color=c=red:s=64x48:d=1 -f lavfi -i sine=d=1 -c:v libx264 -c:a aac ${fixture}`;
  }
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  for (const table of ["attempts", "candidates", "episodes", "downloads", "titles", "settings"]) {
    database.run(`DELETE FROM ${table}`);
  }
  for (const dir of ["downloads", "movies", "tv"]) {
    await rm(join(root, dir), { recursive: true, force: true });
    await mkdir(join(root, dir), { recursive: true });
  }
  SettingsStore.update({
    paths: { downloads: join(root, "downloads"), movies: join(root, "movies"), series: join(root, "tv") },
    watchdog: { pollIntervalSeconds: 1 },
    services: { tmdbApiKey: "test-tmdb-key", prowlarrUrl: "http://prowlarr.test:9696", prowlarrApiKey: "test-prowlarr-key" },
  });
  mockNetwork();
  disk = new FakeDisk();
  space = new DiskSpace(disk);
});

afterEach(() => {
  globalThis.fetch = realFetch;
});

/** Creates a download and runs it to completion against the fake downloader. */
async function runDownload(
  downloader: FakeDownloader,
  tmdbId: number,
  mediaType: "movie" | "tv",
  season: number | null,
  signal = new AbortController().signal,
): Promise<Download> {
  const download = Download.create(Title.findOrCreate(tmdbId, mediaType), season, null);
  await new DownloadRunner(download, new AttemptRunner(downloader, space), signal).run();
  const reloaded = Download.find(download.id);
  if (!reloaded) throw new Error("download vanished");
  return reloaded;
}

/** Resolves once `condition` holds, polling briefly; fails the test after `timeoutMs`. */
async function waitFor(condition: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for a condition");
    await Bun.sleep(20);
  }
}

/** Candidate statuses by title, for compact assertions. */
function candidateStatuses(downloadId: string): Record<string, string> {
  return Object.fromEntries(
    Candidate.forDownload(downloadId).map((candidate) => [
      candidate.title,
      candidate.toRecord().rejectionReason ? `${candidate.status}: ${candidate.toRecord().rejectionReason}` : candidate.status,
    ]),
  );
}

// ---------- Tests ---------- //

describe.skipIf(!hasTools)("download pipeline", () => {
  test("a movie skips a malicious release, saves the next best, and leaves no scratch files", async () => {
    const downloader = new FakeDownloader();
    const download = await runDownload(downloader, 603, "movie", null);

    expect(download.status).toBe("completed");
    expect(download.toSummary().result?.files).toEqual([join(root, "movies", "The Matrix (1999)", "The Matrix (1999).mkv")]);
    expect(candidateStatuses(download.id)).toEqual({
      "The.Matrix.1999.1080p.WEB-DL.x265-FLUX": "rejected: Contains a blocked file type: Codec.exe",
      "The.Matrix.1999.1080p.WEBRip.x264-GRP": "succeeded",
      "The.Matrix.1999.CAM.x264": "rejected: Blacklisted release type CAM",
    });
    expect(Attempt.forDownload(download.id).map((attempt) => attempt.toRecord().outcome)).toEqual(["succeeded", "failed"]);

    // The successful try is timed through every step, for the Admin page
    const [succeeded] = Attempt.forDownload(download.id);
    expect(succeeded?.bytes).toBeGreaterThan(0);
    expect(Object.keys(succeeded?.timings ?? {}).sort()).toEqual(["downloading", "metadata", "saving", "sterilizing"]);

    // Cleanup: no torrents left in the client, no scratch directories
    expect(downloader.live.size).toBe(0);
    expect(await readdir(join(root, "downloads"))).toEqual([]);
  });

  test("a season falls back to episodes when the pack is incomplete, and ends partial", async () => {
    const download = await runDownload(new FakeDownloader(), 100, "tv", 1);

    expect(download.status).toBe("partial");
    expect(download.toSummary().result?.episodes).toEqual({ completed: [1, 2], failed: [3], unaired: [4] });
    expect(Episode.forDownload(download.id).map((episode) => [episode.episodeNumber, episode.status])).toEqual([
      [1, "completed"],
      [2, "completed"],
      [3, "failed"],
      [4, "unaired"],
    ]);
    expect(candidateStatuses(download.id)["Show.S01.1080p.WEB-DL.x265-GRP"]).toBe(
      "rejected: Incomplete season pack: missing E03",
    );
    expect((await readdir(join(root, "tv", "Show (2020)", "Season 01"))).sort()).toEqual([
      "Show - S01E01.mkv",
      "Show - S01E02.mkv",
    ]);
  });

  test("a followed season fetches only the episode that aired since, once it is due", async () => {
    const download = await runDownload(new FakeDownloader(), 100, "tv", 1);
    expect(download.toSummary().following).toBe(true);
    const packAttempts = Attempt.forDownload(download.id).filter((attempt) => attempt.episodeId === null).length;

    // TMDB now dates episode 4 three weeks after episode 3, past the window
    // in which the failed episode 3 is retried
    const season = TMDB_PATHS["/3/tv/100/season/1"] as { episodes: Array<{ episode_number: number; air_date: string }> };
    const listed = season.episodes.find((episode) => episode.episode_number === 4);
    if (!listed) throw new Error("episode 4 missing from the fixture");
    listed.air_date = "2020-02-05";
    try {
      // Aired today only: not due yet, so nothing runs
      const follower = SeasonFollower.getInstance();
      const queue = DownloadQueue.getInstance().useDownloader(new FakeDownloader(), space);
      expect(await follower.check(new Date("2020-02-05T12:00:00Z"))).toEqual([]);

      // The day after: it may only just have aired where it is made, so still not due
      expect(await follower.check(new Date("2020-02-06T12:00:00Z"))).toEqual([]);

      // Two days after: the season is retried and episode 4 is fetched alone, without the pack
      expect(await follower.check(new Date("2020-02-07T12:00:00Z"))).toEqual([download.id]);
      await queue.idle();

      const followed = Download.find(download.id);
      expect(followed?.run).toBe(2);
      expect(followed?.toSummary().result?.episodes).toEqual({ completed: [1, 2, 4], failed: [3], unaired: [] });
      expect(followed?.toSummary().following).toBe(false);
      expect(Attempt.forDownload(download.id).filter((attempt) => attempt.episodeId === null)).toHaveLength(packAttempts);
      expect((await readdir(join(root, "tv", "Show (2020)", "Season 01"))).sort()).toEqual([
        "Show - S01E01.mkv",
        "Show - S01E02.mkv",
        "Show - S01E04.mkv",
      ]);

      // Nothing is left to air, and episode 3 failed too long ago to retry unasked
      expect(await follower.check(new Date("2020-02-08T12:00:00Z"))).toEqual([]);

      // A run cut short by an unreachable indexer leaves no episode stuck
      // mid-flight, and the season keeps what it saved rather than failing
      const mocked = globalThis.fetch;
      globalThis.fetch = Object.assign(
        async (input: string | URL | Request) => {
          if (new URL(input instanceof Request ? input.url : input).pathname === "/api/v1/search") throw new TypeError("ECONNREFUSED");
          return mocked(input);
        },
        { preconnect: realFetch.preconnect },
      );
      queue.retry(download.id);
      await queue.idle();
      expect(Download.find(download.id)?.status).toBe("partial");
      expect(Episode.forDownload(download.id).map((episode) => [episode.episodeNumber, episode.status])).toEqual([
        [1, "completed"],
        [2, "completed"],
        [3, "pending"],
        [4, "completed"],
      ]);

      // With every aired episode saved, a check that cannot reach TMDB leaves the season completed
      Episode.forDownload(download.id).find((episode) => episode.episodeNumber === 3)?.setStatus("completed");
      globalThis.fetch = Object.assign(
        async (input: string | URL | Request) => {
          if (new URL(input instanceof Request ? input.url : input).pathname === "/3/tv/100") throw new TypeError("ECONNREFUSED");
          return mocked(input);
        },
        { preconnect: realFetch.preconnect },
      );
      queue.retry(download.id);
      await queue.idle();
      const unchecked = Download.find(download.id);
      expect(unchecked?.status).toBe("completed");
      expect(unchecked?.toSummary().statusMessage).toStartWith("Saved all 4 aired episode(s); could not check for new ones:");
    } finally {
      listed.air_date = "2999-01-01";
    }
  });

  test("an unavailable client fails the download without blaming any release", async () => {
    const downloader = new FakeDownloader();
    downloader.unavailable = true;
    const download = await runDownload(downloader, 603, "movie", null);

    expect(download.status).toBe("failed");
    expect(download.toSummary().statusMessage).toBe("The torrent client is unavailable");
    expect(candidateStatuses(download.id)["The.Matrix.1999.1080p.WEB-DL.x265-FLUX"]).toBe("pending");
    expect(Attempt.forDownload(download.id)[0]?.toRecord().outcome).toBe("interrupted");
  });

  test("a release the disk cannot hold fails the download before a byte arrives, blaming no release", async () => {
    disk.freeBytes = 6 * GB;
    const downloader = new FakeDownloader();
    const download = await runDownload(downloader, 603, "movie", null);

    // The 4 GB release needs 9 GB with the margin; nothing was requested
    expect(download.status).toBe("failed");
    expect(download.toSummary().statusMessage).toBe(
      `Not enough disk space: this release needs 9.0 GB free in the downloads folder (${join(root, "downloads")}), ` +
        "and only 6.0 GB is available. Free some space, then retry.",
    );
    expect(downloader.startedHandles).toEqual([]);
    expect(candidateStatuses(download.id)).toEqual({
      "The.Matrix.1999.1080p.WEB-DL.x265-FLUX": "rejected: Contains a blocked file type: Codec.exe",
      "The.Matrix.1999.1080p.WEBRip.x264-GRP": "pending",
      "The.Matrix.1999.CAM.x264": "rejected: Blacklisted release type CAM",
    });
    expect(Attempt.forDownload(download.id).map((attempt) => attempt.toRecord().outcome)).toEqual(["interrupted", "failed"]);
    expect(downloader.live.size).toBe(0);
    expect(await readdir(join(root, "downloads"))).toEqual([]);

    // Once space is freed, a retry takes the same release and finishes
    disk.freeBytes = 100 * GB;
    download.startNewRun();
    await new DownloadRunner(download, new AttemptRunner(downloader, space), new AbortController().signal).run();
    expect(Download.find(download.id)?.status).toBe("completed");
    expect(candidateStatuses(download.id)["The.Matrix.1999.1080p.WEBRip.x264-GRP"]).toBe("succeeded");
  });

  test("a season the disk cannot hold stops at the first episode instead of trying every one", async () => {
    disk.freeBytes = 2 * GB;
    const downloader = new FakeDownloader();
    const download = await runDownload(downloader, 100, "tv", 1);

    // The incomplete pack is turned down as usual; the first episode then doesn't fit, and nothing else is tried
    expect(download.status).toBe("failed");
    expect(download.toSummary().statusMessage).toStartWith("Not enough disk space: this release needs 3.0 GB free");
    expect(downloader.startedHandles).toEqual([]);
    expect(candidateStatuses(download.id)).toEqual({
      "Show.S01.1080p.WEB-DL.x265-GRP": "rejected: Incomplete season pack: missing E03",
      "Show.S01E01.1080p.WEB-DL.x265-GRP": "pending",
    });
    expect(Episode.forDownload(download.id).some((episode) => episode.status === "completed")).toBe(false);
  });

  test("a disk that fills up mid-download stops the download without blaming the release", async () => {
    const downloader = new FakeDownloader();
    downloader.writeError = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
    const download = await runDownload(downloader, 603, "movie", null);

    expect(download.status).toBe("failed");
    expect(download.toSummary().statusMessage).toBe(
      `The downloads disk filled up while preparing the release. Free some space in ${join(root, "downloads")}, then retry.`,
    );
    expect(candidateStatuses(download.id)["The.Matrix.1999.1080p.WEBRip.x264-GRP"]).toBe("pending");
    expect(Attempt.forDownload(download.id)[0]?.toRecord().outcome).toBe("interrupted");
    expect(downloader.live.size).toBe(0);
    expect(await readdir(join(root, "downloads"))).toEqual([]);
  });

  test("the engine reporting a full disk stops the download the same way", async () => {
    const downloader = new FakeDownloader();
    downloader.writeError = new DiskFullError("Torrent write failed: ENOSPC: no space left on device, write");
    const download = await runDownload(downloader, 603, "movie", null);

    expect(download.status).toBe("failed");
    expect(download.toSummary().statusMessage).toBe(
      `The downloads disk filled up while preparing the release. Free some space in ${join(root, "downloads")}, then retry.`,
    );
    expect(candidateStatuses(download.id)["The.Matrix.1999.1080p.WEBRip.x264-GRP"]).toBe("pending");
  });

  test("cancelling mid-download cleans up and releases the candidate", async () => {
    const downloader = new FakeDownloader();
    downloader.hang = true;
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);

    const download = await runDownload(downloader, 603, "movie", null, controller.signal);

    expect(download.status).toBe("cancelled");
    expect(Attempt.forDownload(download.id)[0]?.toRecord().outcome).toBe("cancelled");
    expect(downloader.live.size).toBe(0);
    expect(await readdir(join(root, "downloads"))).toEqual([]);
  });

  test("a client call that never returns is caught as stuck, and the release rejected", async () => {
    const downloader = new FakeDownloader();
    downloader.freeze = true;
    SettingsStore.update({ watchdog: { stuckTimeoutMinutes: 0.005 } });

    const download = await runDownload(downloader, 603, "movie", null);

    // The malicious release fails inspection; the clean one hangs and is caught
    expect(download.status).toBe("failed");
    expect(candidateStatuses(download.id)["The.Matrix.1999.1080p.WEBRip.x264-GRP"]).toStartWith(
      "rejected: Stuck: nothing happened while downloading",
    );
    expect(downloader.live.size).toBe(0);
    expect(await readdir(join(root, "downloads"))).toEqual([]);
  });

  test("cancelling escapes a client call that never returns", async () => {
    const downloader = new FakeDownloader();
    downloader.freeze = true;
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);

    const download = await runDownload(downloader, 603, "movie", null, controller.signal);

    expect(download.status).toBe("cancelled");
    expect(Attempt.forDownload(download.id)[0]?.toRecord().outcome).toBe("cancelled");
    expect(downloader.live.size).toBe(0);
  });

  test("cancelling escapes an indexer search that never answers", async () => {
    // Searches hang until their request is aborted
    const mocked = globalThis.fetch;
    globalThis.fetch = Object.assign(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.pathname !== "/api/v1/search") return mocked(input, init);
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
        });
      },
      { preconnect: realFetch.preconnect },
    );
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 200);

    const download = await runDownload(new FakeDownloader(), 603, "movie", null, controller.signal);

    expect(download.status).toBe("cancelled");
    expect(Candidate.forDownload(download.id)).toEqual([]);
  });

  test("recovery closes interrupted attempts, removes their files and torrents, and resumes", async () => {
    // Simulate a crash: an open attempt, its scratch dir, and its torrent
    const downloader = new FakeDownloader();
    const download = Download.create(Title.findOrCreate(603, "movie"), null, null);
    download.setStatus("downloading");
    Candidate.insertMany([
      {
        downloadId: download.id, episodeId: null, title: "The.Matrix.1999.720p.WEB-DL.x264-OLD", indexer: "Fake",
        infoHash: null, magnetUri: "magnet:?xt=urn:btih:matrix-old", downloadUrl: null, sizeMB: 2048, seeders: 50,
        leechers: 1, publishedAt: null, score: 60, status: "pending", rejectionReason: null,
        parsed: new ReleaseParser().parse("The.Matrix.1999.720p.WEB-DL.x264-OLD"),
      },
    ]);
    const [stale] = Candidate.forDownload(download.id);
    if (!stale) throw new Error("candidate missing");
    stale.markAttempting();
    const attempt = Attempt.start({ downloadId: download.id, candidateId: stale.id, episodeId: null, run: 1 });
    const scratch = join(root, "downloads", download.id, stale.id, "payload");
    await mkdir(scratch, { recursive: true });
    await downloader.add({ kind: "magnet", uri: "magnet:?xt=urn:btih:matrix-old" }, { directory: scratch, tag: `findr-${attempt.id}` });

    // Recover with the fake client, then let the resumed download finish
    const queue = DownloadQueue.getInstance().useDownloader(downloader, space);
    await queue.recover();
    await queue.idle();

    expect(Attempt.forDownload(download.id).find((entry) => entry.id === attempt.id)?.toRecord()).toMatchObject({
      outcome: "interrupted",
      reason: "Interrupted by a server restart",
    });
    expect(Candidate.find(stale.id)?.toRecord().rejectionReason).toBe("Interrupted by a server restart");
    expect(downloader.live.size).toBe(0);

    // The resumed run found its stored candidates exhausted, searched once
    // more, skipped the malicious release and saved the good one
    const resumed = Download.find(download.id);
    expect(resumed?.status).toBe("completed");
    expect(candidateStatuses(download.id)["The.Matrix.1999.1080p.WEBRip.x264-GRP"]).toBe("succeeded");
    expect(await readdir(join(root, "downloads"))).toEqual([]);
  });

  /**
   * Starts a movie download behind a VPN the test can pull, and pulls it once
   * the transfer is under way. Returns with the download paused by the killswitch.
   */
  async function pauseDownloadByKillswitch() {
    let tunnel = true;
    const vpn = VpnGuard.getInstance().useProbes({
      interfaces: () =>
        tunnel
          ? { wg0: [{ address: "10.2.0.2", internal: false, family: "IPv4", netmask: "255.255.255.0", mac: "00:00:00:00:00:00", cidr: "10.2.0.2/24" }] }
          : {},
      // All internet traffic is routed through the tunnel while it is up
      route: async (destination) => (tunnel && !destination.includes(":") ? "10.2.0.2" : null),
      watchRoutes: () => null,
      publicIp: async () => "203.0.113.9",
    });
    SettingsStore.update({ vpn: { enabled: true, interfaceName: "wg0" } });
    await vpn.check();

    // Start a download whose transfer never finishes on its own
    const downloader = new FakeDownloader();
    downloader.hang = true;
    const queue = DownloadQueue.getInstance().useDownloader(downloader, space);
    const download = Download.create(Title.findOrCreate(603, "movie"), null, null);
    await queue.recover();
    await waitFor(() => Attempt.activeFor(download.id)?.phase === "downloading");

    // The tunnel drops
    tunnel = false;
    await vpn.check();
    await queue.idle();

    const restore = async () => {
      tunnel = true;
      await vpn.check();
    };
    return { downloader, queue, download, restore };
  }

  test("the killswitch pauses a transfer without blaming the release, and resumes it from the kept files when the VPN is back", async () => {
    const { downloader, queue, download, restore } = await pauseDownloadByKillswitch();

    // The transfer stopped and the download waits, its release untouched
    const paused = Download.find(download.id);
    expect(paused?.status).toBe("queued");
    expect(paused?.toSummary().statusMessage).toBe("Paused until the VPN is back: The VPN interface wg0 is not up");
    expect(candidateStatuses(download.id)["The.Matrix.1999.1080p.WEBRip.x264-GRP"]).toBe("pending");
    expect(Attempt.forDownload(download.id).map((attempt) => attempt.toRecord().outcome)).toContain("interrupted");

    // Its partial files are still on disk
    const payload = join(root, "downloads", download.id, Candidate.pendingFor(download.id, null)[0]?.id ?? "", "payload");
    expect((await readdir(payload, { recursive: true })).length).toBeGreaterThan(0);

    // The tunnel returns: the same release carries on from those files and is saved
    downloader.hang = false;
    await restore();
    await waitFor(() => Download.find(download.id)?.isFinished === true);
    await queue.idle();
    expect(Download.find(download.id)?.status).toBe("completed");
    expect(candidateStatuses(download.id)["The.Matrix.1999.1080p.WEBRip.x264-GRP"]).toBe("succeeded");
    expect(downloader.resumedFrom).toEqual([payload]);

    // Nothing is left behind once it finishes
    expect(await readdir(join(root, "downloads"))).toEqual([]);
  });

  test("cancelling a download the killswitch paused deletes the files it kept", async () => {
    const { queue, download, restore } = await pauseDownloadByKillswitch();
    expect(await readdir(join(root, "downloads"))).toEqual([download.id]);

    await queue.cancel(download.id);
    expect(Download.find(download.id)?.status).toBe("cancelled");
    expect(await readdir(join(root, "downloads"))).toEqual([]);
    await restore();
  });
});
