/**
 * Deletes a title from Findr and its files from storage.
 *
 * Work on the title is stopped first: running downloads are cancelled (each
 * waits for its attempt's cleanup, so whatever it saved is on record) and
 * anyone watching it is stopped, so nothing is writing or reading its files.
 * Then every library file its downloads saved is deleted, with the folders
 * that leaves empty. Only once that succeeds are the downloads, their
 * history and the title forgotten; a file that cannot be deleted leaves the
 * title in place, so deleting it again can finish the job.
 *
 * A file that another title's download also saved, as when two titles share
 * a name and year, is kept for that title.
 */

import { Download } from "../db/models/Download";
import { SettingsStore } from "../db/models/SettingsStore";
import { Title } from "../db/models/Title";
import { LibrarySaver, type RemovalReport } from "../media/LibrarySaver";
import PlaybackService from "../playback/PlaybackService";
import DownloadQueue from "./DownloadQueue";

/** Thrown when some of a title's files could not be deleted; the title is kept. */
export class LibraryRemovalError extends Error {
  constructor(public readonly failed: RemovalReport["failed"]) {
    super(`Could not delete ${failed.length} library file${failed.length === 1 ? "" : "s"}: ${failed.map((entry) => `${entry.path} (${entry.reason})`).join(", ")}`);
    this.name = "LibraryRemovalError";
  }
}

export class TitleRemover {
  /**
   * Deletes the title, its downloads and its library files, answering with
   * what happened to each file. Throws `LibraryRemovalError`, keeping the
   * title, when a file could not be deleted.
   */
  public static async remove(title: Title): Promise<RemovalReport> {
    const queue = DownloadQueue.getInstance();

    // Stop downloads and playback so no file is being written or read
    for (const download of this.downloadsOf(title)) {
      if (!download.isFinished) await queue.cancel(download.id);
    }
    await PlaybackService.getInstance().forgetTitle(title.id);

    // Delete the files the title's downloads saved, sparing any another title also saved
    const downloads = this.downloadsOf(title);
    const shared = this.filesOfOtherTitles(title);
    const files = downloads.flatMap((download) => download.savedFiles).filter((file) => !shared.has(file));
    const settings = SettingsStore.load();
    const report = await new LibrarySaver(settings.paths, settings.naming).remove(files);
    if (report.failed.length > 0) throw new LibraryRemovalError(report.failed);
    if (report.removed.length > 0) console.log(`[Library] Deleted ${report.removed.length} file(s) of title ${title.id}`);

    // Forget the downloads, with their scratch directories and history, then the title
    for (const download of downloads) await queue.remove(download.id);
    title.delete();
    return report;
  }

  /** The title's downloads as they stand now. */
  private static downloadsOf(title: Title): Download[] {
    return Download.forTitles([title.id]).get(title.id) ?? [];
  }

  /** Every library file saved by a download of any other title. */
  private static filesOfOtherTitles(title: Title): Set<string> {
    return new Set(
      Download.withSavedFiles()
        .filter((download) => download.titleId !== title.id)
        .flatMap((download) => download.savedFiles),
    );
  }
}
