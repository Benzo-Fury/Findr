/**
 * The single boundary between the web app and the API.
 *
 * Two things happen here and nowhere else. Every URL the app calls is written
 * down once, so a route rename touches one file. And TMDB's snake_case field
 * names are converted into the camelCase view models the components use — the
 * API forwards TMDB's own naming, so this is where it stops.
 */

import type {
  CreateDownloadRequest,
  DownloadDetail,
  DownloadSummary,
  ListDownloadsQuery,
  Paginated,
  TitleSummary,
} from "@findr/types/downloads"
import type { CredentialsReset } from "@findr/types/account"
import type { AdminHealth, AdminRange, AdminStats } from "@findr/types/admin"
import type { ClaimStatus, SetupClaim, SetupStatus } from "@findr/types/setup"
import type { CastBridgeRecord, CastUrlRecord, CreateCastBridge, CreateCastUrl, CreateSession, CreatedCastBridge, CreditsQuery, CreditsRecord, EncoderTestResult, MarkPlayed, NowPlayingRecord, PlaybackCapabilities, PlaybackDiagnostics, PlaybackLibrary, PlaybackPrefs, PlaybackSessionRecord, RendererCommand, RendererOverrides, RendererPlay, RendererRecord, RendererStatus, ReportProgress } from "@findr/types/playback"
import type { SettingsPatch, SettingsResponse } from "@findr/types/settings"
import type { UpdateStatus } from "@findr/types/updates"
import type { VpnStatus } from "@findr/types/vpn"
import type { GenresResponse, TitleCard as RawTitleCard, TitleCardsResponse } from "@findr/types/tmdb"
import { MAX_PAGE_SIZE } from "@findr/types/downloads"
import type {
  BrowseSort,
  DiscoverFeed,
  DiscoverRow,
  Genre,
  MediaType,
  PosterItem,
  PosterPage,
  TitleCard,
} from "./types"

/* -------------------------------------------------------------------------- */
/* Transport                                                                  */
/* -------------------------------------------------------------------------- */

/** Error codes the API returns, in the words a user should see instead. */
const ERROR_MESSAGES: Record<string, string> = {
  already_downloading: "This is already downloading.",
  not_finished: "Wait for the download to finish first.",
  candidate_not_found: "That release is no longer available.",
  tmdb_unavailable: "TMDB is unreachable right now. Try again shortly.",
  unknown_source: "That list does not exist.",
  not_found: "That item no longer exists.",
  library_delete_failed: "Some of its files could not be deleted from storage, so the title was kept. Check the folder's permissions and try again.",
  unauthorized: "Your session expired. Sign in again.",
  forbidden: "Only admins can do that.",
  rate_limited: "Too many requests. Wait a moment and try again.",
  validation_failed: "Some of those values are not valid.",
  reset_required: "Set your own email and password first.",
  remote_access_disabled: "Remote access is disabled. Enable it on the Settings page from the server itself.",
  email_unchanged: "Choose your own email address.",
  email_taken: "Another account already uses that email.",
  invalid_setup_code: "That setup code doesn't match. Copy it again from Findr's log.",
  reset_not_required: "This account already has its own credentials.",
  no_update: "Findr is already up to date.",
  update_in_progress: "An update is already installing.",
  source_install: "Findr is running from source. Update it with git.",
  docker_install: "Findr is running in a container. Update it by pulling the new image.",
  no_asset: "This release has no build for this platform.",
  not_writable: "Findr cannot replace its own executable here.",
  downloads_active: "Wait until no downloads are queued or running.",
  playback_disabled: "Playback is turned off on this server.",
  not_playable: "This file is not ready to play yet.",
  ffmpeg_missing: "ffmpeg is not installed on the server, so nothing can be played.",
  transcode_required: "This device can't play the file as it is, and transcoding is turned off.",
  transcode_limit: "Too many videos are being converted right now. Try again shortly.",
  transcodes_path_unset: "Set a downloads path in Settings so playback has somewhere to work.",
  session_not_found: "Playback stopped. Press play to start again.",
  casting_disabled: "Casting is turned off on this server.",
  audio_track_not_found: "That audio track is no longer in the file.",
  cast_address_unknown: "Findr can't tell what address your TV should use. Set one under Settings, Playback.",
  renderer_not_found: "That TV is no longer on the network.",
  renderer_failed: "The TV didn't accept the video. It may not support this file.",
  renderer_busy: "Someone else is playing on that TV.",
}

/** Raised for any non-2xx response, carrying the API's error code when present. */
export class ApiError extends Error {
  constructor(
    message: string,
    public readonly code: string | null,
    public readonly status: number,
  ) {
    super(message)
  }
}

/** Turns a failed response into an ApiError with the friendliest message available. */
async function toError(res: Response): Promise<ApiError> {
  const body = await res.json().catch(() => ({}) as Record<string, unknown>)
  const code = typeof body.error === "string" ? body.error : null

  const message =
    (code && ERROR_MESSAGES[code]) ?? code ?? `Request failed: ${res.status}`

  return new ApiError(message, code, res.status)
}

/** Performs a request and decodes the JSON body, throwing ApiError on failure. */
async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init)
  if (!res.ok) throw await toError(res)
  return res.json() as Promise<T>
}

/** Performs a request that answers with no body, such as a delete. */
async function send(url: string, init: RequestInit): Promise<void> {
  const res = await fetch(url, init)
  if (!res.ok && res.status !== 204) throw await toError(res)
}

/** Serialises a JSON body with the header the validation middleware expects. */
function json(body: unknown, method: "POST" | "PATCH" | "PUT" = "POST"): RequestInit {
  return {
    method,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }
}

/** Builds a query string from defined values only. */
function query(params: Record<string, string | number | undefined>): string {
  const search = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) search.set(key, String(value))
  }
  return search.toString()
}

/* -------------------------------------------------------------------------- */
/* TMDB conversion                                                            */
/* -------------------------------------------------------------------------- */

/** A poster item exactly as the API sends it, in TMDB's naming. */
interface RawPosterItem {
  id: number
  media_type: MediaType
  title: string
  poster_path: string | null
  vote_average: number
  year?: string
  backdrop_path?: string | null
  genre_ids?: number[]
  overview?: string
}

interface RawPosterPage {
  page: number
  total_pages: number
  total_results: number
  results: RawPosterItem[]
}

/** Converts one API poster item into the camelCase shape components render. */
function toPosterItem(raw: RawPosterItem): PosterItem {
  return {
    id: raw.id,
    mediaType: raw.media_type,
    title: raw.title,
    posterPath: raw.poster_path,
    voteAverage: raw.vote_average,
    year: raw.year,
    backdropPath: raw.backdrop_path,
    genreIds: raw.genre_ids,
    overview: raw.overview,
  }
}

/** Converts one API title card into its camelCase view model. */
function toTitleCard(raw: RawTitleCard): TitleCard {
  return {
    id: raw.id,
    mediaType: raw.media_type,
    title: raw.title,
    year: raw.year,
    posterPath: raw.poster_path,
    backdropPath: raw.backdrop_path,
    genres: raw.genres,
    voteAverage: raw.vote_average,
    seasons: raw.number_of_seasons,
  }
}

/** Converts a paginated poster response, page envelope included. */
function toPosterPage(raw: RawPosterPage): PosterPage {
  return {
    page: raw.page,
    totalPages: raw.total_pages,
    totalResults: raw.total_results,
    results: raw.results.map(toPosterItem),
  }
}

/* -------------------------------------------------------------------------- */
/* Titles                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * Every requested title, however many pages that takes. The first page tells
 * how many there are; the rest are fetched a few at a time.
 */
export async function fetchAllTitles(init?: RequestInit): Promise<TitleSummary[]> {
  const first = await request<Paginated<TitleSummary>>(
    `/api/titles?${query({ page: 1, pageSize: MAX_PAGE_SIZE })}`,
    init,
  )
  const pageCount = Math.ceil(first.total / MAX_PAGE_SIZE)
  const rest: TitleSummary[][] = []

  // Four pages in flight at a time keeps a large library quick without flooding the API
  for (let page = 2; page <= pageCount; page += 4) {
    const batch = Array.from({ length: Math.min(4, pageCount - page + 1) }, (_, offset) =>
      request<Paginated<TitleSummary>>(`/api/titles?${query({ page: page + offset, pageSize: MAX_PAGE_SIZE })}`, init),
    )
    for (const result of await Promise.all(batch)) rest.push(result.items)
  }

  return [...first.items, ...rest.flat()]
}

/** Forgets a title and its download history. Library files are kept. */
export function deleteTitle(id: string): Promise<void> {
  return send(`/api/titles/${id}`, { method: "DELETE" })
}

/* -------------------------------------------------------------------------- */
/* Downloads                                                                  */
/* -------------------------------------------------------------------------- */

/** A page of downloads, newest activity first. */
export function fetchDownloads(
  options: Partial<Pick<ListDownloadsQuery, "page" | "pageSize" | "state" | "status">> = {},
  init?: RequestInit,
): Promise<Paginated<DownloadSummary>> {
  return request(`/api/downloads?${query(options)}`, init)
}

/** Everything about one download: episodes, candidates and attempts. */
export function fetchDownload(id: string, init?: RequestInit): Promise<DownloadDetail> {
  return request(`/api/downloads/${id}`, init)
}

/** Queues a movie, or one season of a show. */
export function createDownload(body: CreateDownloadRequest): Promise<DownloadSummary> {
  return request("/api/downloads", json(body))
}

/** Stops a download; resolves once it has cleaned up. */
export function cancelDownload(id: string): Promise<DownloadSummary> {
  return request(`/api/downloads/${id}/cancel`, { method: "POST" })
}

/** Runs a finished download again, optionally trying a specific release first. */
export function retryDownload(id: string, candidateId?: string): Promise<DownloadSummary> {
  return request(`/api/downloads/${id}/retry`, json(candidateId ? { candidateId } : {}))
}

/** Removes a download and its history. Library files are kept. */
export function deleteDownload(id: string): Promise<void> {
  return send(`/api/downloads/${id}`, { method: "DELETE" })
}

/* -------------------------------------------------------------------------- */
/* Settings                                                                   */
/* -------------------------------------------------------------------------- */

/** The server's settings. Admins only. */
export function fetchSettings(): Promise<SettingsResponse> {
  return request("/api/settings")
}

/** Changes any subset of settings and returns the result. Admins only. */
export function updateSettings(patch: SettingsPatch): Promise<SettingsResponse> {
  return request("/api/settings", json(patch, "PATCH"))
}

/** The VPN killswitch's latest verdict. Admins only. */
export function fetchVpnStatus(init?: RequestInit): Promise<VpnStatus> {
  return request("/api/vpn", init)
}

/** Runs every VPN check now, looking the public IP up afresh. Admins only. */
export function checkVpn(): Promise<VpnStatus> {
  return request("/api/vpn/check", { method: "POST" })
}

/* -------------------------------------------------------------------------- */
/* Admin                                                                      */
/* -------------------------------------------------------------------------- */

/** The Admin page's figures for one period. Admins only. */
export function fetchAdminStats(range: AdminRange, init?: RequestInit): Promise<AdminStats> {
  return request(`/api/admin/stats?range=${range}`, init)
}

/** Live health of everything Findr depends on. Admins only. */
export function fetchAdminHealth(init?: RequestInit): Promise<AdminHealth> {
  return request("/api/admin/health", init)
}

/* -------------------------------------------------------------------------- */
/* Updates                                                                    */
/* -------------------------------------------------------------------------- */

/** The running version, the latest release, and whether it can be installed. */
export function fetchUpdateStatus(init?: RequestInit): Promise<UpdateStatus> {
  return request("/api/updates", init)
}

/** Asks GitHub for the latest release now. Admins only. */
export function checkForUpdates(): Promise<UpdateStatus> {
  return request("/api/updates/check", { method: "POST" })
}

/** Starts installing the available update; Findr restarts when it is done. Admins only. */
export function installUpdate(): Promise<UpdateStatus> {
  return request("/api/updates/install", { method: "POST" })
}

/* -------------------------------------------------------------------------- */
/* Playback                                                                   */
/* -------------------------------------------------------------------------- */

/** Whether playback is on, and whether the server can transcode. Answers even while playback is off. */
export function fetchPlaybackCapabilities(init?: RequestInit): Promise<PlaybackCapabilities> {
  return request("/api/playback/capabilities", init)
}

/** Everything playable with the signed-in user's progress, plus what to continue and watch next. */
export function fetchPlaybackLibrary(init?: RequestInit): Promise<PlaybackLibrary> {
  return request("/api/playback/library", init)
}

/** Starts playing a movie or episode on this device. */
export function createPlaybackSession(body: CreateSession): Promise<PlaybackSessionRecord> {
  return request("/api/playback/sessions", json(body))
}

/** A Google Cast URL for another audio track or quality of what a receiver already casts. */
export function createCastUrl(body: CreateCastUrl): Promise<CastUrlRecord> {
  return request("/api/playback/cast", json(body))
}

/** Ends a playback session, freeing its work on the server. */
export function endPlaybackSession(id: string): Promise<void> {
  return send(`/api/playback/sessions/${id}`, { method: "DELETE" })
}

/**
 * Reports where the player is. `keepalive` lets the last report of a closing
 * page still reach the server.
 */
export function reportPlaybackProgress(body: ReportProgress, keepalive = false): Promise<void> {
  return send("/api/playback/progress", { ...json(body), keepalive })
}

/** Where an episode's end credits start; the first ask may take several seconds. */
export function fetchCredits(key: CreditsQuery, init?: RequestInit): Promise<CreditsRecord> {
  const query = new URLSearchParams({ titleId: key.titleId, season: String(key.season), episode: String(key.episode) })
  return request(`/api/playback/credits?${query}`, init)
}

/** Marks a movie or episode played or unplayed. */
export function markPlayed(body: MarkPlayed): Promise<void> {
  return send("/api/playback/played", json(body))
}

/** The signed-in user's playback preferences. */
export function fetchPlaybackPrefs(): Promise<PlaybackPrefs> {
  return request("/api/playback/prefs")
}

/** Replaces the signed-in user's playback preferences. */
export function updatePlaybackPrefs(prefs: PlaybackPrefs): Promise<PlaybackPrefs> {
  return request("/api/playback/prefs", json(prefs, "PUT"))
}

/** TVs Findr can cast to, of any kind; `refresh` searches again rather than reusing a recent search. */
export function fetchRenderers(refresh = false): Promise<RendererRecord[]> {
  return request(`/api/playback/renderers${refresh ? "?refresh=1" : ""}`)
}

/** What a TV Findr is driving is doing. */
/** The TVs playing something the signed-in user started. */
export function fetchCasts(init?: RequestInit): Promise<RendererStatus[]> {
  return request("/api/playback/casts", init)
}

export function fetchRendererStatus(id: string, init?: RequestInit): Promise<RendererStatus> {
  return request(`/api/playback/renderers/${encodeURIComponent(id)}`, init)
}

/** Plays a movie or episode on a TV. */
export function playOnRenderer(id: string, body: RendererPlay): Promise<RendererStatus> {
  return request(`/api/playback/renderers/${encodeURIComponent(id)}/play`, json(body))
}

/** Sends play, pause, seek, stop or volume to a TV. */
export function commandRenderer(id: string, command: RendererCommand): Promise<RendererStatus> {
  return request(`/api/playback/renderers/${encodeURIComponent(id)}/command`, json(command))
}

/** Replaces an admin's corrections to what a TV plays; null fields follow the TV. */
export function setRendererCapabilities(id: string, overrides: RendererOverrides): Promise<RendererRecord> {
  return request(`/api/playback/renderers/${encodeURIComponent(id)}/capabilities`, json(overrides, "PUT"))
}

/** Shows Findr's splash on a TV picked to cast to. */
export function showRendererSplash(id: string): Promise<void> {
  return send(`/api/playback/renderers/${encodeURIComponent(id)}/splash`, { method: "POST" })
}

/** Clears the splash from a TV that is no longer picked. */
export function hideRendererSplash(id: string): Promise<void> {
  return send(`/api/playback/renderers/${encodeURIComponent(id)}/splash`, { method: "DELETE" })
}

/** The cast bridges added to this server (admins only). */
export function fetchCastBridges(init?: RequestInit): Promise<CastBridgeRecord[]> {
  return request("/api/playback/bridges", init)
}

/** Adds a cast bridge; the token in the answer is never shown again (admins only). */
export function createCastBridge(body: CreateCastBridge): Promise<CreatedCastBridge> {
  return request("/api/playback/bridges", json(body))
}

/** Removes a cast bridge, disconnecting it (admins only). */
export function deleteCastBridge(id: string): Promise<void> {
  return send(`/api/playback/bridges/${encodeURIComponent(id)}`, { method: "DELETE" })
}

/** Every session playing right now (admins only). */
export function fetchNowPlaying(init?: RequestInit): Promise<NowPlayingRecord[]> {
  return request("/api/playback/admin/sessions", init)
}

/** Stops anyone's session (admins only). */
export function stopNowPlaying(id: string): Promise<void> {
  return send(`/api/playback/admin/sessions/${encodeURIComponent(id)}`, { method: "DELETE" })
}

/** Encodes a test picture with the saved encoder settings (admins only). */
export function testEncoder(): Promise<EncoderTestResult> {
  return request("/api/playback/admin/encoder-test", { method: "POST" })
}

/** What stops this machine playing as well as it could, worst first, from the last hardware check (admins only). */
export function fetchPlaybackDiagnostics(init?: RequestInit): Promise<PlaybackDiagnostics> {
  return request("/api/playback/admin/diagnostics", init)
}

/* -------------------------------------------------------------------------- */
/* Account                                                                    */
/* -------------------------------------------------------------------------- */

/** Replaces the initial `admin` / `admin` credentials. The session stays signed in. */
export function resetCredentials(body: CredentialsReset): Promise<void> {
  return send("/api/account/credentials", json(body))
}

/* -------------------------------------------------------------------------- */
/* Setup                                                                      */
/* -------------------------------------------------------------------------- */

/** What first-run setup still needs. Admins only; `refresh` looks for ffmpeg again. */
export function fetchSetupStatus(refresh = false): Promise<SetupStatus> {
  return request(`/api/setup${refresh ? "?refresh=true" : ""}`)
}

/** Whether this server is still unclaimed, and whether this browser is on the server itself. Public. */
export function fetchClaimStatus(): Promise<ClaimStatus> {
  return request("/api/setup/claim")
}

/** Claims an unclaimed server with the setup code from its log, choosing the admin's email and password. */
export function claimSetup(body: SetupClaim): Promise<void> {
  return send("/api/setup/claim", json(body))
}

/* -------------------------------------------------------------------------- */
/* TMDB                                                                       */
/* -------------------------------------------------------------------------- */

/** Named lists the API's source catalog serves. */
export type ListSource =
  | "trending"
  | "top-rated"
  | "popular"
  | "trending-movies"
  | "new-releases"
  | "acclaimed"
  | "airing-today"

/**
 * One page of a named list. Sources defined over both movies and shows honour
 * the media type; the rest ignore it.
 */
export function fetchList(
  source: ListSource,
  page = 1,
  mediaType?: string,
): Promise<PosterPage> {
  const params = new URLSearchParams({ page: String(page) })
  if (mediaType && mediaType !== "all") params.set("type", mediaType)

  return request<RawPosterPage>(`/api/tmdb/list/${source}?${params}`).then(toPosterPage)
}

/** The pre-built discover rows. */
export async function fetchDiscoverFeed(): Promise<DiscoverFeed> {
  const raw = await request<{ rows: { id: string; title: string; items: RawPosterItem[] }[] }>(
    "/api/tmdb/discover-feed",
  )

  const rows: DiscoverRow[] = raw.rows.map((row) => ({
    id: row.id,
    title: row.title,
    items: row.items.map(toPosterItem),
  }))

  return { rows }
}

/** Multi-search across movies and shows. */
export function searchTMDB(query: string, init?: RequestInit): Promise<PosterPage> {
  return request<RawPosterPage>(
    `/api/tmdb/search?q=${encodeURIComponent(query)}`,
    init,
  ).then(toPosterPage)
}

/**
 * Full details for a title. Left as raw TMDB JSON — the detail dialog reads a
 * long tail of fields that only it cares about.
 */
export function fetchTMDBDetails(
  mediaType: MediaType,
  id: number,
  init?: RequestInit,
): Promise<Record<string, unknown>> {
  return request<Record<string, unknown>>(`/api/tmdb/details/${mediaType}/${id}`, init)
}

/** Most title cards one request may ask for; the API enforces the same ceiling. */
export const TITLE_CARD_BATCH = 50

/** Title cards for up to `TITLE_CARD_BATCH` TMDB identities. Unresolvable ones are left out. */
export async function fetchTitleCards(
  keys: { mediaType: MediaType; id: number }[],
  init?: RequestInit,
): Promise<TitleCard[]> {
  const ids = keys.map((key) => `${key.mediaType}:${key.id}`).join(",")
  const raw = await request<TitleCardsResponse>(`/api/tmdb/cards?${query({ ids })}`, init)
  return raw.cards.map(toTitleCard)
}

/** Every genre, merged by name across movies and shows. */
export async function fetchGenres(): Promise<Genre[]> {
  const raw = await request<GenresResponse>("/api/tmdb/genres")
  return raw.genres
}

/** What a genre browse asks for. A side's genre id is omitted when it has none. */
export interface BrowseOptions {
  mediaType: MediaType | "all"
  movieGenre?: number
  tvGenre?: number
  sort: BrowseSort
  page: number
}

/** One page of titles in a genre. */
export function browseTMDB(options: BrowseOptions, init?: RequestInit): Promise<PosterPage> {
  const params = query({
    type: options.mediaType,
    movieGenre: options.movieGenre,
    tvGenre: options.tvGenre,
    sort: options.sort,
    page: options.page,
  })
  return request<RawPosterPage>(`/api/tmdb/browse?${params}`, init).then(toPosterPage)
}

/** Trending posters for the login backdrop. The one endpoint open to guests. */
export function fetchFeatured(): Promise<PosterItem[]> {
  return request<RawPosterItem[]>("/api/tmdb/featured").then((items) =>
    items.map(toPosterItem),
  )
}
