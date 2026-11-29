import { describe, expect, test } from "bun:test";
import SeasonFollower from "./SeasonFollower";

/** Today, for every case below. */
const NOW = new Date("2026-11-29T09:00:00Z");

describe("SeasonFollower.dueEpisodes", () => {
  test("an unaired episode is due two days after its air date", () => {
    const tracked = [
      { episodeNumber: 1, status: "completed" as const },
      { episodeNumber: 2, status: "unaired" as const },
      { episodeNumber: 3, status: "unaired" as const },
      { episodeNumber: 4, status: "unaired" as const },
    ];
    const listed = [
      { number: 1, airDate: "2026-11-14" },
      { number: 2, airDate: "2026-11-27" },
      { number: 3, airDate: "2026-11-28" },
      { number: 4, airDate: null },
    ];
    expect(SeasonFollower.dueEpisodes(tracked, listed, NOW)).toEqual([2]);
  });

  test("a failed episode is retried for two weeks after it aired", () => {
    const tracked = [
      { episodeNumber: 1, status: "failed" as const },
      { episodeNumber: 2, status: "failed" as const },
    ];
    const listed = [
      { number: 1, airDate: "2026-11-01" },
      { number: 2, airDate: "2026-11-20" },
    ];
    expect(SeasonFollower.dueEpisodes(tracked, listed, NOW)).toEqual([2]);
  });

  test("an aired episode TMDB listed since is due", () => {
    const tracked = [{ episodeNumber: 1, status: "completed" as const }];
    const listed = [
      { number: 1, airDate: "2026-11-14" },
      { number: 2, airDate: "2026-11-21" },
    ];
    expect(SeasonFollower.dueEpisodes(tracked, listed, NOW)).toEqual([2]);
  });

  test("an episode a broken environment kept from being tried is retried like a failed one", () => {
    const tracked = [
      { episodeNumber: 1, status: "pending" as const },
      { episodeNumber: 2, status: "pending" as const },
    ];
    const listed = [
      { number: 1, airDate: "2026-11-01" },
      { number: 2, airDate: "2026-11-27" },
    ];
    expect(SeasonFollower.dueEpisodes(tracked, listed, NOW)).toEqual([2]);
  });

  test("saved, cancelled and in-flight episodes are never due", () => {
    const tracked = [
      { episodeNumber: 1, status: "completed" as const },
      { episodeNumber: 2, status: "cancelled" as const },
      { episodeNumber: 3, status: "searching" as const },
    ];
    const listed = [
      { number: 1, airDate: "2026-11-27" },
      { number: 2, airDate: "2026-11-27" },
      { number: 3, airDate: "2026-11-27" },
    ];
    expect(SeasonFollower.dueEpisodes(tracked, listed, NOW)).toEqual([]);
  });
});
