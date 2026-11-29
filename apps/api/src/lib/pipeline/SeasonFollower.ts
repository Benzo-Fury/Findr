/**
 * Fetches the episodes of seasons that are still airing, as they air.
 *
 * A season requested part-way through its run saves what has aired and keeps
 * the rest as `unaired` episodes. Every few hours the follower asks TMDB for
 * each such season's air dates and, once an episode is due, retries the
 * season's download. The download runner then does the real work: it marks
 * newly aired episodes pending and fetches only those, leaving what is
 * already saved alone.
 *
 * An episode is due two days after its air date. TMDB dates an episode by
 * the day it airs where it is made, which can already be the next day in UTC,
 * so the extra day keeps Findr from searching before the episode is out and
 * gives releases time to appear. One that aired but failed (usually because
 * no release was out yet), or that a run stopped by a broken environment
 * never got to, is tried again on each check for two weeks after it aired,
 * then left for a manual retry. A season stops being followed once nothing is
 * left to air or retry, when it is cancelled, or when a later download of it
 * replaces it.
 */

import type { EpisodeStatus } from "@findr/types/downloads";
import { Download } from "../db/models/Download";
import { Episode } from "../db/models/Episode";
import { SettingsStore } from "../db/models/SettingsStore";
import SelfManagedSingleton from "../other/SelfManagedSingleton";
import TMDB, { type SeasonEpisode } from "../tmdb/TMDB";
import DownloadQueue, { QueueError } from "./DownloadQueue";

// ---------- Constants ---------- //

/** How often followed seasons are checked. */
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** How many days after its air date an episode is due. */
const DUE_AFTER_DAYS = 2;

/** How long after airing a failed episode keeps being retried automatically. */
const FAILED_RETRY_DAYS = 14;

// ---------- Follower ---------- //

export default class SeasonFollower extends SelfManagedSingleton {
  private timer: ReturnType<typeof setInterval> | null = null;
  /** The check in progress, shared by anyone who asks for one meanwhile. */
  private checking: Promise<string[]> | null = null;

  /** Checks now and then every few hours. */
  public start(): void {
    void this.check();
    this.timer = setInterval(() => void this.check(), CHECK_INTERVAL_MS);
  }

  /** Stops the timer. A check already running finishes on its own. */
  public stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /**
   * Checks every followed season once and retries those with an episode due,
   * resolving to the ids of the downloads retried. Never throws: a season
   * TMDB cannot answer for is skipped until the next check.
   */
  public check(now = new Date()): Promise<string[]> {
    this.checking ??= this.run(now).finally(() => {
      this.checking = null;
    });
    return this.checking;
  }

  /**
   * The numbers of the episodes due to be fetched: aired at least two days
   * ago and either still waiting to air in Findr's eyes, not tracked at all (TMDB
   * listed it since), or failed or left pending within the retry window.
   */
  public static dueEpisodes(
    tracked: ReadonlyArray<{ episodeNumber: number; status: EpisodeStatus }>,
    listed: readonly SeasonEpisode[],
    now: Date,
  ): number[] {
    // Air dates are calendar days, compared as ISO strings
    const daysAgo = (days: number) => new Date(now.getTime() - days * DAY_MS).toISOString().slice(0, 10);
    const dueBy = daysAgo(DUE_AFTER_DAYS);
    const failedSince = daysAgo(FAILED_RETRY_DAYS);
    const statuses = new Map(tracked.map((episode) => [episode.episodeNumber, episode.status]));

    return listed
      .filter((episode) => {
        if (episode.airDate === null || episode.airDate > dueBy) return false;
        const status = statuses.get(episode.number);
        if (status === undefined || status === "unaired") return true;
        return (status === "failed" || status === "pending") && episode.airDate >= failedSince;
      })
      .map((episode) => episode.number);
  }

  // ---------- Checking ---------- //

  /** One pass over the followed seasons, oldest request first. */
  private async run(now: Date): Promise<string[]> {
    if (!SettingsStore.section("queue").followAiring) return [];
    const retried: string[] = [];

    // Seasons with nothing to air and no episode retried lately have nothing left to fetch
    const retriedSince = new Date(now.getTime() - FAILED_RETRY_DAYS * DAY_MS);
    for (const download of Download.following(retriedSince)) {
      const season = download.season ?? 0;
      try {
        // Ask TMDB for the season's air dates as they stand today
        const listed = await TMDB.getInstance().seasonEpisodes(download.tmdbId, season);
        const due = SeasonFollower.dueEpisodes(Episode.forDownload(download.id), listed, now);
        if (due.length === 0) continue;

        // The season was requested again while TMDB answered, so that download fetches it
        if (Download.findUnfinished(download.titleId, download.season)) continue;

        // Retrying fetches only what is missing; saved episodes are skipped
        DownloadQueue.getInstance().retry(download.id);
        retried.push(download.id);
        console.log(`[Follower] tv/${download.tmdbId} season ${season}: episode(s) ${due.join(", ")} due, fetching`);
      } catch (error) {
        // Started by hand meanwhile, so the work is already underway
        if (error instanceof QueueError && error.code === "not_finished") continue;
        console.warn(
          `[Follower] Could not check tv/${download.tmdbId} season ${season}:`,
          error instanceof Error ? error.message : error,
        );
      }
    }
    return retried;
  }
}
