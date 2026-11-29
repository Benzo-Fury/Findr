# Configuration

Findr has two kinds of configuration, stored in two places:

| Kind | Where | Changed by | Examples |
|---|---|---|---|
| **Deployment** - how and where the server runs | Environment variables (`.env`), all optional | Whoever runs the server; needs a restart | Database file, ffmpeg paths, proxy trust, port override |
| **Settings** - everything else | The database, edited on the **Settings** page | Admins, in the browser; most apply to the next download | Service URLs and API keys, library paths, naming, release preferences, scoring, watchdog, VPN killswitch, remote access |

There is no config file. API keys are stored in the database but never sent back to the browser, and nothing the browser can edit can point Findr at an executable.

---

## Environment variables

Bun reads `.env` from the working directory automatically - in development that is `apps/api/.env`; for the compiled `findr` binary it is the directory you run it from. A starting point is in [`apps/api/.env.example`](../apps/api/.env.example).

None is required, so Findr starts without a `.env`. Startup fails with a list of problems if a variable is malformed.

### Server

| Variable | Required | Default | Description |
|---|---|---|---|
| `NODE_ENV` | No | `development` | `production` in builds. In development the API proxies the web app to Vite and trusts `http://localhost:5173` for auth. |
| `PORT` | No | - | Overrides the port set under [Access](#access--access). Leave it unset; it is the way back in when the configured port is taken. |
| `DATABASE_PATH` | No | `data/findr.db` | SQLite file (the folder is created on first run). Relative paths resolve from the repo root in development, and from the working directory for the compiled binary. |
| `TRUST_PROXY` | No | `false` | Believe the first `X-Forwarded-For` address, for rate limiting and for the remote access check. Only enable behind a reverse proxy you control. |
| `FFMPEG_PATH` | No | see below | ffmpeg binary, which cleans every download and packages library files for [playback](#playback--playback). An env var on purpose - an executable path should not be editable from a browser. |
| `FFPROBE_PATH` | No | see below | ffprobe binary, used to read a file's streams before it is cleaned and each library file's streams and keyframes for playback. |
| `PROWLARR_URL` | No | - | A Prowlarr address to start from, such as `http://prowlarr:9696` in the Docker stack. Fills the `prowlarrUrl` setting only while it is empty. |
| `PROWLARR_CONFIG` | No | - | Path to Prowlarr's `config.xml`, mounted read-only in the Docker stack. Its API key fills the `prowlarrApiKey` setting only while that is empty, so the key never has to be copied across. Read again whenever setup checks, since Prowlarr writes the file on its own first start. |
| `UPDATES_URL` | No | `https://api.github.com/repos/Benzo-Fury/Findr/releases/latest` | Where new versions are looked for: a GitHub API "latest release" URL. Point a fork at its own releases. See [Updates](#updates--updates). |
| `FINDR_CONTAINER` | No | detected | Whether Findr runs in a container, which only notifies of updates. Unset means detect it from `/.dockerenv` (Docker) or `/run/.containerenv` (Podman); set `true` or `false` to decide. See [Updates](#updates--updates). |

**Finding ffmpeg.** Each binary is looked for in order: the path in `FFMPEG_PATH` / `FFPROBE_PATH`, then the copy inside a compiled executable, then the one on `PATH`. A candidate counts only once it answers `-version`. The executables for Linux, macOS and Windows carry a pinned FFmpeg build (see [ThirdParty.md](ThirdParty.md)), written out to `bin/` beside the database the first time it is used and checked against its hash on every start. The Docker image uses the copy inside its executable too. These builds include every hardware encoder Findr offers; the encoder's driver still comes from the system (see [converting video](Playback.md#converting-video)). Without ffmpeg nothing can be downloaded or played; setup and the startup log say so.

### Cast bridge

Read only by `findr bridge`, which runs Findr as a [cast bridge](Playback.md#tvs-on-another-network) on another network. Each stands in for the command-line option of the same name, which wins when both are given. A bridge uses no database and none of the variables above.

| Variable | Required | Default | Description |
|---|---|---|---|
| `FINDR_SERVER` | Yes | - | Findr's address, as the browser opens it (`--server`). |
| `FINDR_BRIDGE_TOKEN` | Yes | - | The token shown when the bridge was added under **Settings → Playback** (`--token`). |
| `FINDR_BRIDGE_PORT` | No | `34572` | The port TVs fetch video from (`--port`). |
| `FINDR_BRIDGE_MEDIA_URL` | No | this machine's address | The address TVs fetch video from, when the bridge's own address on its network isn't it (`--media-url`). |

---

## Session secret

Findr signs session cookies with a random secret it generates on first run and keeps in `auth.secret`, in the same folder as the database (`data/` by default), readable only by the user Findr runs as. There is nothing to set. Back it up with the database; if it is lost or deleted, a new one is generated and everyone is signed out, but no data is lost.

It is kept out of the database on purpose: the database stores session tokens, and the secret is what stops a token copied out of a leaked database or backup from being used as a cookie.

---

## First sign-in

Sign-up is disabled. When the database has no accounts, Findr creates one admin that signs in as **`admin`** / **`admin`** (it is stored as `admin@findr.local`; typing either works). That account must set its own email and password before it can do anything else - every other page and API call is refused until it does - and doing so signs out any other session that used the old credentials. New passwords must be at least 8 characters.

Because remote access is off by default (see [Access](#access--access)), `admin` / `admin` only works from the machine Findr runs on. Further accounts are created on the Settings page.

**From another machine** - a container, a headless server - use the **setup code** instead. While the initial admin still has to set its credentials, Findr prints a random code in its log every time it starts (`docker compose logs findr` in the Docker stack). Opening Findr from elsewhere then shows a claim screen rather than the sign-in form: enter the code with your own email and password, and Findr replaces `admin` / `admin` with them and turns on `allowRemote`, so you can sign in from that browser. Until the server is claimed, remote requests reach only the web app and the claim itself; `admin` / `admin` stays local. The code lives only in memory, changes with every restart, and stops working once the credentials are replaced either way.

An SSH tunnel works too: `ssh -L 34571:localhost:34571 user@your-vps`, then open `http://localhost:34571` on your own machine. The request arrives from the server's own loopback interface, so `admin` / `admin` is accepted and remote access can stay off.

After the account, an admin is walked through the rest of first-run setup: the TMDB and Prowlarr keys, the library paths and a check that ffmpeg was found. It can't be dismissed while something downloads need is missing, and everything in it stays editable under Settings.

---

## Settings

Admins edit these on the **Settings** page; they are stored in the database and read at the start of each unit of work, so changes apply to the next download without a restart (the torrent port is the exception). Every setting has a default, so a fresh install works once the services and paths are set.

The same data is available at `GET /api/settings` and `PATCH /api/settings` (admins only; a patch may contain any subset of fields and is validated as a whole before anything is saved). API keys are never returned: both answer with them blanked, plus a `configured` map saying which are set.

### Services - `services`

| Field | Description |
|---|---|
| `prowlarrUrl` | Base URL of your [Prowlarr](https://prowlarr.com/) instance, e.g. `http://localhost:9696` (`http://prowlarr:9696` in the Docker stack). Required. |
| `prowlarrApiKey` | Prowlarr API key (Prowlarr → Settings → General; the Docker stack reads it from Prowlarr's config, see `PROWLARR_CONFIG`). Required. Prowlarr's download links are saved with the key removed, and it is re-attached only when Findr fetches from this URL. |
| `prowlarrTimeoutSeconds` | How long a search may wait for Prowlarr, 10–600 seconds (default `60`). Prowlarr answers only once its slowest indexer has, so one slow or stalled indexer can push every search past this. Prefer disabling that indexer in Prowlarr; raise this if your indexers are simply slow. |
| `tmdbApiKey` | [TMDB](https://developer.themoviedb.org/) API key, for browsing, metadata, episode lists and naming. Required. |
| `anthropicApiKey` | Enables the wrong-title filter (see below). Optional; without it the filter is skipped. |

The three keys are secrets: stored in the database, never sent to the browser. On the page a key field shows only whether a key is saved; typing replaces it and **Remove** clears it. Through the API, an empty string clears a key.

### Library paths - `paths`

Absolute paths on the server. They must be set before the first download. In a container they start as `/media/downloads`, `/media/movies` and `/media/tv`, all on the Docker stack's one media mount.

| Field | Description |
|---|---|
| `downloads` | Scratch space. Each attempt gets its own folder, `downloads/<download id>/<release id>/`, deleted when the attempt ends however it ends. |
| `movies` | Library root for movies, e.g. your Jellyfin or Plex movies folder. |
| `series` | Library root for shows. |

Files are placed atomically: they are written under a hidden temporary name inside the destination folder and renamed into place, so the library never contains a half-written file - even across filesystems or if Findr is killed mid-copy, in which case the hidden `.findr-partial` temporary it was writing is removed when Findr next starts. A season pack is saved one episode at a time, and each file is recorded on its download the moment it lands, so if saving stops part-way - the library disk fills up, the download is cancelled, Findr restarts - the episodes already saved stay in the library, are listed and playable, and a retry fetches only the rest.

### Naming - `naming`

Templates using `{title}`, `{year}`, `{season}` and `{episode}`. Titles and years come from TMDB; seasons and episodes are zero-padded. `.mkv` is always appended. Characters illegal on macOS, Linux or Windows are removed, and empty `()` from a missing year are dropped.

| Field | Default | Example |
|---|---|---|
| `movieFolder` | `{title} ({year})` | `Interstellar (2014)/` |
| `movieFile` | `{title} ({year})` | `Interstellar (2014).mkv` |
| `seriesFolder` | `{title} ({year})` | `Breaking Bad (2008)/` |
| `seasonFolder` | `Season {season}` | `Season 01/` |
| `seriesFile` | `{title} - S{season}E{episode}` | `Breaking Bad - S01E01.mkv` |

A file holding several episodes is named with a range, e.g. `S01E01-E02`.

### Release preferences - `preferences`

| Field | Default | Description |
|---|---|---|
| `resolutions` | `1080p, 720p, 2160p` | Preferred resolutions, best first. Unlisted resolutions score nothing for resolution but are not rejected. Options: `480p`, `720p`, `1080p`, `2160p`. |
| `maxFileSizeGB` | `10` | Largest allowed size per movie or per episode. Season packs are judged per episode. |
| `minSeeders` | `5` | Releases with fewer seeders are rejected. |
| `blacklistedReleaseTypes` | `CAM, TS, SCR` | Release types never downloaded. |

### Scoring weights - `scoring`

How much each quality signal counts when ranking releases that passed the hard filters. Each weight is the most that signal can add. The rank tables they scale - which codecs, release types and groups are preferred - are in [`packages/config/src/scoring.ts`](../packages/config/src/scoring.ts).

| Field | Default | Description |
|---|---|---|
| `resolution` | `30` | Scaled by position in your resolution list. |
| `fileSize` | `25` | Peaks at the ideal size; very small or very large files score negatively. |
| `seeders` | `25` | Logarithmic, up to `seederCap`. |
| `codec` | `20` | AV1 over x265 over x264. |
| `releaseType` | `20` | Web and Blu-ray sources over rips. |
| `releaseGroup` | `5` | Full weight for known-good groups, a little for any named group. |
| `uploadDate` | `3` | Newer uploads, fading to nothing over a year. |
| `repack` | `2` | Added to repacks and propers. |
| `idealMovieSizeGB` | `4` | Size per movie that scores best. |
| `idealEpisodeSizeGB` | `1.2` | Size per episode that scores best. |
| `seederCap` | `1000` | Seeders beyond this add nothing. |
| `bloated4KPenalty` | `15` | Subtracted from 2160p releases above `bloated4KSizeGB`. |
| `bloated4KSizeGB` | `20` | Per movie or episode. |

### Queue - `queue`

| Field | Default | Description |
|---|---|---|
| `maxConcurrent` | `2` | Downloads running at once. |
| `maxAttempts` | `5` | Failed attempts allowed per unit of work - the movie, the season pack, or each episode - in one run before that unit gives up. Attempts cut short by a restart or by an unavailable service do not count. |
| `followAiring` | `true` | Keep fetching seasons that are still airing. Every 6 hours Findr checks TMDB for each season whose latest download saved what had aired and left episodes still to air, and retries it once an episode is two days past its air date (TMDB dates an episode by the day it airs where it is made, which can be a day behind the date in UTC). Only the missing episodes are fetched, and a check that meets an unavailable service leaves a season that saved episodes `partial`, not `failed` (or `completed`, if nothing that has aired is missing). A season requested before its first episode airs shows as Airing until it does. An aired episode that failed (usually because no release was out yet), or that a run stopped by an unavailable service never reached, is retried on each check for 14 days after it aired, then left for a manual retry. A cancelled season is not followed. |

### Download watchdog - `watchdog`

A torrent that trips any of these is abandoned, its files deleted, and the next release tried. The same happens to an attempt that hangs outright at any step (see `stuckTimeoutMinutes`), and cleanup afterwards is time-limited, so a hung step can never hold up a download or a cancel.

| Field | Default | Description |
|---|---|---|
| `metadataTimeoutMinutes` | `5` | How long a magnet may take to produce its file list. |
| `stallTimeoutMinutes` | `10` | How long a download may go without receiving any new data. |
| `minSpeedKBps` | `50` | Average speed floor, judged over a full `speedWindowMinutes`. `0` disables it. |
| `speedWindowMinutes` | `10` | The window the average speed is measured over. |
| `pollIntervalSeconds` | `5` | How often progress is checked. |
| `stuckTimeoutMinutes` | `10` | How long any step of an attempt - fetching, downloading, sterilizing, saving - may show no sign of life before it counts as stuck. A sign of life is a torrent poll answering (however little arrived), ffmpeg reporting progress, or bytes copied into the library, so a slow or seedless torrent is never caught by this; the checks above handle those. |

### Wrong-title filter - `llmFilter`

An optional pass that asks Claude which of the best-scoring releases are clearly for a different title - a remake, sequel, spin-off or similarly named film - and drops them before anything downloads. It only runs when an Anthropic API key is set under `services`. It **fails open**: on any error, refusal or timeout every release is kept, so it can never block a download.

| Field | Default | Description |
|---|---|---|
| `enabled` | `true` | Turn the filter on or off. |
| `model` | `claude-haiku-4-5` | Claude model used. |
| `maxCandidates` | `20` | How many of the top-scoring releases are screened. |
| `timeoutSeconds` | `20` | Request timeout. |

### Torrent client - `torrent`

| Field | Default | Description |
|---|---|---|
| `port` | `6881` | Port of the built-in torrent client: TCP for peers, UDP for the DHT. Forward it on your router for better speeds; `0` picks a random free port. Read when the client starts, so a change applies after Findr restarts. |

### VPN killswitch - `vpn`

| Field | Default | Description |
|---|---|---|
| `enabled` | `false` | Run torrents only through the VPN: every torrent socket is bound to the VPN interface's address, and the engine is cut off whenever a check fails. Port mapping then only asks the VPN's gateway, and peers are tried in plaintext first, since the VPN already encrypts. |
| `interfaceName` | - | The VPN's network interface, such as `wg0` or `tun0`; a trailing `*` matches a prefix (`utun*` on macOS). Required while `enabled`: with it empty, torrents stay blocked. Internet traffic must also be routed through it. |
| `homeIps` | - | Optional. Your home connection's public IPv4/IPv6 addresses, comma separated. When set, the public address is looked up and torrents stop if it is one of these or the lookup fails. |

How each check works, what it can't cover, and how to add a killswitch outside Findr: **[VPN.md](VPN.md)**.

### Playback - `playback`

| Field | Default | Description |
|---|---|---|
| `enabled` | `true` | Let signed-in users watch library files in Findr. Turning it off at once ends every session, stops their ffmpeg runs and hides playback in the web app; what was indexed and watched is kept for when it comes back on. |
| `transcoding` | `true` | Re-encode video a device can't play as it is. Off means such files fail with `transcode_required`; audio is still converted. |
| `transcodesPath` | - | Scratch folder for prepared segments. Empty uses `.transcodes` inside the downloads path. Session folders left from a previous run are cleared when Findr starts; anything else in it is left alone. |
| `maxConcurrentTranscodes` | `2` | Video transcodes at once. Sessions that copy the video are cheap and not counted. |
| `remoteMaxBitrateMbps` | `0` | Bitrate cap for clients outside the local network (anything not loopback, private, link-local or unique-local). `0` means none. |
| `maxTranscodeResolution` | `1080p` | The tallest picture a transcode produces. |
| `hardwareAcceleration` | `auto` | Hardware for transcodes: `auto` (the first that works on this machine), `videotoolbox` (Apple), `nvenc` (NVIDIA), `qsv` (Intel Quick Sync), `vaapi` (Intel or AMD on Linux), `amf` (AMD on Windows), `rkmpp` (Rockchip), or `none` (the CPU alone, with x264). Decoding, scaling, tone mapping and encoding each run on the hardware where it can, and fall back to the CPU where it can't; a choice that doesn't work here converts on the CPU. The bundled ffmpeg has all of them; the machine needs the driver. **Test hardware** on the Settings page shows what runs where. See [Converting video](Playback.md#converting-video). |
| `vaapiDevice` | `/dev/dri/renderD128` | The render node VA-API and Quick Sync use on Linux. A container needs it passed through. |
| `encoderPreset` | `veryfast` | x264 preset for transcodes. CPU encoder only. |
| `h264Crf` | `23` | Quality for transcodes; lower is better and larger. Hardware encoders take it as their constant-quality level, except VideoToolbox, which encodes to a target bitrate. A device's bitrate choice caps it further. |
| `threads` | `0` | ffmpeg threads per transcode; `0` lets ffmpeg decide. CPU encoder only. |
| `toneMapping` | `true` | Map HDR to SDR when transcoding for a screen that can't show HDR, and in scrubbing thumbnails: on the hardware where it can, else with `tonemapx` (the bundled ffmpeg has it), else zscale; with none of them HDR is converted as it is and looks washed out. A browser that maps HDR down itself is sent HDR as it is, unless its user turns on **Convert HDR on the server** in the player. |
| `casting` | `true` | Offer Google Cast, AirPlay and DLNA TVs. While on, a device on the local network may fetch media with the token in its URL even when `access.allowRemote` is off; nothing else is opened. |
| `chromecastProfile` | `1080p` | What Chromecasts on this network decode, since they can't say: `1080p` (H.264 up to 1080p, every Chromecast) or `4k-hdr` (HEVC Main 10, 4K and HDR10 as well: the Chromecast Ultra, Chromecast with Google TV 4K and Google TV Streamer). Files they can't take are converted. |
| `castBaseUrl` | - | The address TVs on the server's network fetch media from. Empty uses this machine's private IPv4 address and Findr's port. Set it when that address isn't reachable from the TV, as in a container on a bridge network. Chromecast and AirPlay TVs cast to from a browser outside that network use `access.publicUrl` instead, or this when it is a public address. See [Casting](Playback.md#casting). |
| `trickplay` | `true` | Make scrubbing thumbnails for every library file in the background, kept beside the database. |
| `trickplayIntervalSeconds` | `10` | Seconds between thumbnails. Changing it makes them again. |
| `trickplayWidth` | `320` | Thumbnail width in pixels. Changing it makes them again. |
| `throttleTranscodes` | `true` | Stop producing segments once `throttleAheadSeconds` ahead of the player. |
| `throttleAheadSeconds` | `180` | How far ahead segments are prepared before pausing. |
| `segmentSeconds` | `6` | Target segment length. Copied video cuts on its own keyframes, so its segments can run longer. |
| `segmentKeepSeconds` | `600` | Segments further behind the player than this are deleted. |
| `minResumePercent` | `5` | Stopping before this share of the runtime keeps no resume point. |
| `maxResumePercent` | `90` | Stopping after this share marks the item watched. |
| `minResumeDurationSeconds` | `300` | Items shorter than this always start from the beginning. |

How playback works and what each decision means: **[Playback.md](Playback.md)**.

### Access - `access`

| Field | Default | Description |
|---|---|---|
| `port` | `34571` | Port for the web app and API. Read at startup, so a change applies after a restart. The `PORT` environment variable overrides it. |
| `publicUrl` | - | The URL people open Findr at, when that is a hostname rather than `localhost` or an IP - a reverse proxy's URL, or a name like `nas.local`. Read at startup. |
| `allowRemote` | `false` | Answer requests from other machines. While off, Findr serves only requests from the server itself (loopback), the web app included. |

The setting can only be turned on from the Settings page, which the initial `admin` account cannot reach until it has set its own credentials, so a fresh install is never exposed with its default login.

Sign-ins are accepted only from pages served at `http://localhost:<port>`, at `publicUrl`, or at an IP address (how other machines on your network reach Findr). A page at any other hostname is refused even if that name points at the server, which stops a website from rebinding its own domain to your machine and signing in as the initial `admin`. So set `publicUrl` whenever you open Findr by name. An `https` public URL also makes the session cookie `Secure`.

Behind a reverse proxy on the same machine, every request reaches Findr from loopback. Findr treats such forwarded requests as remote unless `TRUST_PROXY` is set, in which case it judges the client named in `X-Forwarded-For`. So with a local proxy, either turn on `allowRemote` or set `TRUST_PROXY`; never set `TRUST_PROXY` without a proxy in front, or any client could claim to be local.

### Updates - `updates`

| Field | Default | Description |
|---|---|---|
| `autoInstall` | `false` | Install a new release by itself as soon as no downloads are queued or running, then restart. Standalone executables only; never in a container. |

Findr asks GitHub for the latest release when it starts and every six hours, and the Library and Settings pages show a banner when it is newer than the running version. Every signed-in user sees the banner; only admins can act on it.

- **Standalone executable** - admins can install from the banner. Findr downloads the release's executable for its platform (`findr-<target>`) into its own directory, checks it against the release's `SHA256SUMS.txt`, renames it over the running file and restarts into it. The database, the session secret and any `.env` live outside the executable, so settings, accounts, sessions and the library carry over. Installing is refused while downloads are queued or running, since a restart would interrupt them, and new downloads are held until the install finishes or fails. A failed install leaves the old executable in place, and is not retried automatically for that version.
- **Source checkout** (`bun run start`) - only told about the release. Check out its tag, run `bun install` and `bun run build`, and restart.
- **Container** (Docker, Podman) - only told about the release, even though it runs a compiled executable: a swapped executable would be lost the next time the container is recreated. Pull the new image and recreate the container, e.g. `docker compose pull && docker compose up -d`. Findr knows it is in a container from `/.dockerenv` or `/run/.containerenv`, or from `FINDR_CONTAINER`, which an image can set to declare itself.

Restarting starts a detached copy of the new executable with the same arguments and working directory. Under systemd (detected by `INVOCATION_ID`) Findr instead exits with code 75 and leaves the restart to the unit, which needs `Restart=on-failure` or `Restart=always`. With another supervisor that restarts Findr whenever it exits, the detached copy and the supervisor's copy race for the port and the loser exits. The executable's directory must be writable by the user Findr runs as.

---

## What gets rejected, and when

For reference, every check a release goes through, in order:

1. **Search** - Prowlarr results are de-duplicated (the same torrent from several indexers counts once).
2. **Hard filters** - wrong structure (a TV release for a movie, a single episode for a season, a multi-season pack), blacklisted type, too few seeders, over the size limit, or a movie from a different year. Rejected with the reason; never downloaded.
3. **Wrong-title filter** - optional, see above.
4. **File inspection** - after the torrent's file list arrives but *before any payload downloads*: any executable or script (`.exe`, `.scr`, `.lnk`, `.bat`, `.cmd`, `.ps1`, `.msi`, `.js`, …) rejects the whole torrent, as does an archive-only release or one with no full-length video in a container Findr takes (`.mkv`, `.webm`, `.mp4`, `.m4v`, `.mov`; AVI, MPEG-TS, VOB and the like are refused). Season packs must contain every aired episode. Only the needed video files are downloaded.
5. **Watchdog** - while downloading, see above.
6. **Sterilize** - the file must really be Matroska/WebM or MP4/MOV, judged from its first bytes rather than its name. ffmpeg then reads it as exactly that format, from the local file only, and rejects it when it can't be read, has no video, or has video (or only audio) outside the allowed codecs: H.264, HEVC, AV1 and VP9 video; AAC, AC-3, E-AC-3, DTS, TrueHD, FLAC, Opus, MP3, Vorbis and PCM audio. What survives is remuxed, not re-encoded, to Matroska with only video and audio: no subtitles, attachments, cover art, chapters, tags or titles; audio keeps its language.
7. **Stuck** - at any step, an attempt with no sign of life for `stuckTimeoutMinutes` is rejected, see above.
