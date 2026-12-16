import bcrypt from "bcryptjs";
import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { CatalogProviderId, NamingSettings, QualityCodecFamily, SettingsUpdate, SettingsView, SoulseekSettingsView } from "../shared/types.js";
import { writeJsonAtomic } from "./file-ops.js";

export type EngineSettings = {
  /** Candidates at or above this score (0-100) download without review. */
  autoAcceptScore: number;
  /** Candidates between this and the auto-accept score wait in the review queue. */
  reviewScore: number;
  verifyDuration: boolean;
  verifyFingerprint: boolean;
  sourcePriority: CatalogProviderId[];
  disabledSources: CatalogProviderId[];
  wantedEnabled: boolean;
  wantedIntervalMinutes: number;
  followCheckHours: number;
  autoDownloadFollowedReleases: boolean;
};

export type QualitySettings = {
  /** Lowest acceptable source bitrate per codec family, in kbps. */
  minimumBitrateKbps: Record<QualityCodecFamily, number>;
};

export type MusicBrainzSettings = {
  /** Text search against MusicBrainz for files that fingerprinting could not identify. */
  textSearchEnabled: boolean;
  maxTextLookupsPerScan: number;
  catalogSource: "musicbrainz" | "spotify";
};

/**
 * The bundled Soulseek client. NaviClean creates the account and the internal API key itself;
 * none of it is entered by the user.
 */
export type SoulseekSettings = {
  enabled: boolean;
  sharingAcceptedAt: string | null;
  username: string;
  password: string;
  apiKey: string;
  uploadSlots: number;
  uploadSpeedLimitKiB: number;
};

export type PrivateSettings = {
  auth: {
    enabled: boolean;
    username: string;
    passwordHash: string;
    mustChangePassword?: boolean;
  };
  navidrome: {
    baseUrl: string;
    username: string;
    password: string;
  };
  catalog: {
    spotify: {
      enabled?: boolean;
      clientId: string;
      clientSecret: string;
      market: string;
    };
    providers: {
      maxConcurrentDownloads: number;
      opusQuality: 160 | 192 | 256;
      mp3FallbackEnabled: boolean;
      mp3FallbackQuality: 192 | 256 | 320;
    };
    discovery: {
      requestsPerMinute: number;
    };
  };
  identification: {
    acoustIdEnabled: boolean;
    acoustIdApiKey: string;
    useEmbeddedTagsAsHints: boolean;
    usePathAsHints: boolean;
    autoAcceptUniqueFingerprintMatches: boolean;
    requireReviewBeforeFileChanges: boolean;
  };
  naming: NamingSettings;
  scan: {
    extensions: string[];
    autoScanEnabled: boolean;
    autoScanTime: string;
  };
  cleanup: {
    emptyFolderExclusions: string[];
  };
  engine?: EngineSettings;
  quality?: QualitySettings;
  musicbrainz?: MusicBrainzSettings;
  soulseek?: SoulseekSettings;
};

export const defaultEngineSettings: EngineSettings = {
  autoAcceptScore: 80,
  reviewScore: 55,
  verifyDuration: true,
  verifyFingerprint: true,
  sourcePriority: ["youtube", "jiosaavn", "soulseek"],
  disabledSources: [],
  wantedEnabled: true,
  wantedIntervalMinutes: 30,
  followCheckHours: 24,
  autoDownloadFollowedReleases: false
};

export const defaultQualitySettings: QualitySettings = {
  minimumBitrateKbps: {
    opus: 96,
    vorbis: 112,
    aac: 128,
    mp3: 160,
    other: 128
  }
};

export const defaultMusicBrainzSettings: MusicBrainzSettings = {
  textSearchEnabled: true,
  maxTextLookupsPerScan: 300,
  catalogSource: "musicbrainz"
};

export const defaultSoulseekUploadSlots = 2;
/** About 8 Mbit/s, so uploads never crowd out a media server sharing the same connection. */
export const defaultSoulseekUploadSpeedLimitKiB = 1024;

/** The port peers connect to. Map the same port on the host; Soulseek tells peers this number. */
export function soulseekListenPort() {
  const port = Number.parseInt(process.env.NAVICLEAN_SOULSEEK_PORT || "", 10);
  return Number.isInteger(port) && port > 0 && port < 65536 ? port : 50300;
}

export function soulseekSettings(settings: PrivateSettings): SoulseekSettings {
  return normalizeSoulseekSettings(settings.soulseek);
}

/** Soulseek downloads only once the user has turned it on and accepted that their library is shared. */
export function soulseekActive(settings: PrivateSettings) {
  const soulseek = soulseekSettings(settings);
  return soulseek.enabled && Boolean(soulseek.sharingAcceptedAt);
}

export function toSoulseekSettingsView(settings: PrivateSettings): SoulseekSettingsView {
  const soulseek = soulseekSettings(settings);
  return {
    enabled: soulseek.enabled,
    sharingAcceptedAt: soulseek.sharingAcceptedAt,
    username: soulseek.username,
    uploadSlots: soulseek.uploadSlots,
    uploadSpeedLimitKiB: soulseek.uploadSpeedLimitKiB,
    listenPort: soulseekListenPort()
  };
}

export function engineSettings(settings: PrivateSettings): EngineSettings {
  return normalizeEngineSettings(settings.engine);
}

export function qualitySettings(settings: PrivateSettings): QualitySettings {
  return normalizeQualitySettings(settings.quality);
}

export function musicBrainzSettings(settings: PrivateSettings): MusicBrainzSettings {
  return normalizeMusicBrainzSettings(settings.musicbrainz);
}

export function passwordProblem(password: string, username: string) {
  if (password.length < 8) {
    return "Use at least 8 characters.";
  }
  if (password.toLowerCase() === "admin" || password.toLowerCase() === username.toLowerCase()) {
    return "Choose a password that is not the default or your username.";
  }
  return null;
}

const defaultExtensions = [
  ".flac",
  ".mp3",
  ".m4a",
  ".aac",
  ".ogg",
  ".opus",
  ".wav",
  ".aiff",
  ".aif",
  ".alac",
  ".wma"
];
const defaultScan = {
  extensions: defaultExtensions,
  autoScanEnabled: true,
  autoScanTime: "02:00"
};
const defaultCleanup = {
  // Keep the pre-rebrand .spotifybu path excluded so existing TrackKeep installs remain safe.
  emptyFolderExclusions: ["provider-downloads", ".spotifybu/tmp/provider-downloads"]
};
const defaultNaming: NamingSettings = {
  libraryPath: process.env.NAVICLEAN_MUSIC_DIR || "/music",
  recycleBinPath: path.join(process.env.NAVICLEAN_MUSIC_DIR || "/music", ".naviclean-trash")
};
const defaultCatalog = {
  spotify: {
    enabled: true,
    clientId: process.env.SPOTIFY_CLIENT_ID || "",
    clientSecret: process.env.SPOTIFY_CLIENT_SECRET || "",
    market: process.env.SPOTIFY_MARKET || "US"
  },
  providers: {
    maxConcurrentDownloads: 1,
    opusQuality: 192 as const,
    mp3FallbackEnabled: true,
    mp3FallbackQuality: 320 as const
  },
  discovery: {
    requestsPerMinute: 40
  }
};
const defaultIdentification = {
  acoustIdEnabled: false,
  acoustIdApiKey: process.env.ACOUSTID_API_KEY || "",
  useEmbeddedTagsAsHints: true,
  usePathAsHints: true,
  autoAcceptUniqueFingerprintMatches: true,
  requireReviewBeforeFileChanges: true
};

const dataDir = process.env.NAVICLEAN_DATA_DIR || path.resolve(process.cwd(), ".data");
const settingsPath = path.join(dataDir, "settings.json");
let fallbackPasswordHash: string | null = null;

export function getDataDir() {
  return dataDir;
}

export async function loadSettings(): Promise<PrivateSettings> {
  await fs.mkdir(dataDir, { recursive: true });

  try {
    const raw = await fs.readFile(settingsPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<PrivateSettings>;
    const settings = normalizeSettings(parsed);
    if (!parsed.soulseek?.username || !parsed.soulseek.password || !parsed.soulseek.apiKey) {
      // The Soulseek account and API key are generated once and must stay the same afterwards.
      await saveSettings(settings);
    }
    return settings;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }

    const settings = await createDefaultSettings();
    await saveSettings(settings);
    return settings;
  }
}

export async function saveSettings(settings: PrivateSettings) {
  await writeJsonAtomic(settingsPath, settings);
}

export function toSettingsView(settings: PrivateSettings): SettingsView {
  return {
    auth: {
      enabled: settings.auth.enabled,
      username: settings.auth.username
    },
    navidrome: {
      baseUrl: settings.navidrome.baseUrl,
      username: settings.navidrome.username,
      passwordSet: settings.navidrome.password.length > 0
    },
    catalog: {
      spotify: {
        enabled: settings.catalog.spotify.enabled !== false,
        clientId: settings.catalog.spotify.clientId,
        clientSecretSet: settings.catalog.spotify.clientSecret.length > 0,
        market: settings.catalog.spotify.market
      },
      providers: settings.catalog.providers,
      discovery: settings.catalog.discovery
    },
    identification: {
      acoustIdEnabled: settings.identification.acoustIdEnabled,
      acoustIdApiKeySet: Boolean(settings.identification.acoustIdApiKey),
      useEmbeddedTagsAsHints: settings.identification.useEmbeddedTagsAsHints,
      usePathAsHints: settings.identification.usePathAsHints,
      autoAcceptUniqueFingerprintMatches: settings.identification.autoAcceptUniqueFingerprintMatches,
      requireReviewBeforeFileChanges: settings.identification.requireReviewBeforeFileChanges
    },
    naming: {
      libraryPath: settings.naming.libraryPath,
      recycleBinPath: settings.naming.recycleBinPath
    },
    scan: settings.scan,
    cleanup: settings.cleanup,
    engine: engineSettings(settings),
    quality: qualitySettings(settings),
    musicbrainz: musicBrainzSettings(settings),
    soulseek: toSoulseekSettingsView(settings)
  };
}

export async function updateSettings(update: SettingsUpdate): Promise<PrivateSettings> {
  const current = await loadSettings();
  const next: PrivateSettings = {
    auth: { ...current.auth },
    navidrome: { ...current.navidrome },
    catalog: {
      spotify: { ...current.catalog.spotify },
      providers: { ...current.catalog.providers },
      discovery: { ...current.catalog.discovery }
    },
    identification: { ...current.identification },
    naming: { ...current.naming },
    scan: { ...current.scan, extensions: [...current.scan.extensions] },
    cleanup: { ...current.cleanup, emptyFolderExclusions: [...current.cleanup.emptyFolderExclusions] },
    engine: engineSettings(current),
    quality: qualitySettings(current),
    musicbrainz: musicBrainzSettings(current),
    soulseek: soulseekSettings(current)
  };

  if (update.auth) {
    if (typeof update.auth.enabled === "boolean") {
      next.auth.enabled = update.auth.enabled;
    }
    if (typeof update.auth.username === "string" && update.auth.username.trim()) {
      next.auth.username = update.auth.username.trim();
    }
    if (typeof update.auth.password === "string" && update.auth.password.length > 0) {
      const problem = passwordProblem(update.auth.password, next.auth.username);
      if (problem) {
        throw new SettingsValidationError(problem);
      }
      next.auth.passwordHash = await bcrypt.hash(update.auth.password, 12);
      next.auth.mustChangePassword = false;
    }
  }

  if (update.engine) {
    next.engine = normalizeEngineSettings({ ...next.engine, ...update.engine } as Partial<EngineSettings>);
  }

  if (update.quality?.minimumBitrateKbps) {
    next.quality = normalizeQualitySettings({
      minimumBitrateKbps: { ...next.quality!.minimumBitrateKbps, ...update.quality.minimumBitrateKbps }
    });
  }

  if (update.musicbrainz) {
    next.musicbrainz = normalizeMusicBrainzSettings({ ...next.musicbrainz, ...update.musicbrainz });
  }

  if (update.soulseek) {
    const soulseek = { ...next.soulseek! };
    if (update.soulseek.acceptSharing === true && !soulseek.sharingAcceptedAt) {
      soulseek.sharingAcceptedAt = new Date().toISOString();
    }
    if (update.soulseek.enabled === true) {
      if (!soulseek.sharingAcceptedAt) {
        throw new SettingsValidationError("Soulseek shares your music library with other users. Accept that before turning it on.");
      }
      soulseek.enabled = true;
    } else if (update.soulseek.enabled === false) {
      soulseek.enabled = false;
    }
    if (typeof update.soulseek.uploadSlots === "number") {
      soulseek.uploadSlots = clampInteger(update.soulseek.uploadSlots, 1, 20, soulseek.uploadSlots);
    }
    if (typeof update.soulseek.uploadSpeedLimitKiB === "number") {
      soulseek.uploadSpeedLimitKiB = clampInteger(update.soulseek.uploadSpeedLimitKiB, 0, 1_000_000, soulseek.uploadSpeedLimitKiB);
    }
    next.soulseek = soulseek;
  }

  if (update.navidrome) {
    if (typeof update.navidrome.baseUrl === "string") {
      next.navidrome.baseUrl = trimTrailingSlash(update.navidrome.baseUrl.trim());
    }
    if (typeof update.navidrome.username === "string") {
      next.navidrome.username = update.navidrome.username.trim();
    }
    if (typeof update.navidrome.password === "string" && update.navidrome.password.length > 0) {
      next.navidrome.password = update.navidrome.password;
    }
  }

  if (update.catalog?.spotify) {
    if (typeof update.catalog.spotify.enabled === "boolean") {
      next.catalog.spotify.enabled = update.catalog.spotify.enabled;
    }
    if (typeof update.catalog.spotify.clientId === "string") {
      next.catalog.spotify.clientId = update.catalog.spotify.clientId.trim();
    }
    if (typeof update.catalog.spotify.clientSecret === "string" && update.catalog.spotify.clientSecret.length > 0) {
      next.catalog.spotify.clientSecret = update.catalog.spotify.clientSecret;
    }
    if (typeof update.catalog.spotify.market === "string") {
      next.catalog.spotify.market = normalizeSpotifyMarket(update.catalog.spotify.market, next.catalog.spotify.market);
    }
  }

  if (update.identification) {
    const identification = next.identification;
    if (typeof update.identification.acoustIdEnabled === "boolean") {
      identification.acoustIdEnabled = update.identification.acoustIdEnabled;
    }
    if (typeof update.identification.acoustIdApiKey === "string" && update.identification.acoustIdApiKey.length > 0) {
      identification.acoustIdApiKey = update.identification.acoustIdApiKey.trim();
    }
    if (typeof update.identification.useEmbeddedTagsAsHints === "boolean") {
      identification.useEmbeddedTagsAsHints = update.identification.useEmbeddedTagsAsHints;
    }
    if (typeof update.identification.usePathAsHints === "boolean") {
      identification.usePathAsHints = update.identification.usePathAsHints;
    }
    if (typeof update.identification.autoAcceptUniqueFingerprintMatches === "boolean") {
      identification.autoAcceptUniqueFingerprintMatches = update.identification.autoAcceptUniqueFingerprintMatches;
    }
    if (typeof update.identification.requireReviewBeforeFileChanges === "boolean") {
      identification.requireReviewBeforeFileChanges = update.identification.requireReviewBeforeFileChanges;
    }
  }

  if (update.catalog?.providers) {
    if (typeof update.catalog.providers.maxConcurrentDownloads === "number") {
      next.catalog.providers.maxConcurrentDownloads = clampInteger(update.catalog.providers.maxConcurrentDownloads, 1, 3, 1);
    }
    next.catalog.providers.opusQuality = normalizeChoice(
      update.catalog.providers.opusQuality,
      [160, 192, 256] as const,
      next.catalog.providers.opusQuality
    );
    if (typeof update.catalog.providers.mp3FallbackEnabled === "boolean") {
      next.catalog.providers.mp3FallbackEnabled = update.catalog.providers.mp3FallbackEnabled;
    }
    next.catalog.providers.mp3FallbackQuality = normalizeChoice(
      update.catalog.providers.mp3FallbackQuality,
      [192, 256, 320] as const,
      next.catalog.providers.mp3FallbackQuality
    );
  }

  if (update.catalog?.discovery) {
    if (typeof update.catalog.discovery.requestsPerMinute === "number") {
      next.catalog.discovery.requestsPerMinute = clampInteger(update.catalog.discovery.requestsPerMinute, 10, 60, 40);
    }
  }

  if (update.naming) {
    next.naming = normalizeNamingSettings(next.naming, update.naming);
  }

  if (update.scan) {
    next.scan = normalizeScanSettings(next.scan, update.scan);
  }

  if (update.cleanup) {
    next.cleanup = normalizeCleanupSettings(next.cleanup, update.cleanup);
  }

  await saveSettings(next);
  return next;
}

export class SettingsValidationError extends Error {}

async function createDefaultSettings(): Promise<PrivateSettings> {
  return {
    auth: {
      enabled: true,
      username: "admin",
      passwordHash: await bcrypt.hash("admin", 12),
      mustChangePassword: true
    },
    navidrome: {
      baseUrl: "",
      username: "",
      password: ""
    },
    catalog: defaultCatalog,
    identification: defaultIdentification,
    naming: defaultNaming,
    scan: defaultScan,
    cleanup: defaultCleanup,
    engine: defaultEngineSettings,
    quality: defaultQualitySettings,
    musicbrainz: defaultMusicBrainzSettings,
    soulseek: normalizeSoulseekSettings(undefined)
  };
}

export function normalizeSettings(partial: Partial<PrivateSettings>): PrivateSettings {
  const fallback = {
    auth: {
      enabled: true,
      username: "admin"
    },
    navidrome: {
      baseUrl: "",
      username: "",
      password: ""
    },
    catalog: defaultCatalog,
    identification: defaultIdentification,
    naming: defaultNaming,
    scan: defaultScan,
    cleanup: defaultCleanup
  };

  return {
    auth: {
      enabled: partial.auth?.enabled ?? fallback.auth.enabled,
      username: partial.auth?.username || fallback.auth.username,
      passwordHash: partial.auth?.passwordHash || getFallbackPasswordHash(),
      mustChangePassword: partial.auth?.passwordHash ? partial.auth.mustChangePassword === true : true
    },
    navidrome: {
      baseUrl: trimTrailingSlash(partial.navidrome?.baseUrl || fallback.navidrome.baseUrl),
      username: partial.navidrome?.username || fallback.navidrome.username,
      password: partial.navidrome?.password || fallback.navidrome.password
    },
    catalog: normalizeCatalogSettings(partial.catalog),
    identification: normalizeIdentificationSettings(partial.identification),
    naming: normalizeNamingSettings(fallback.naming, partial.naming),
    scan: normalizeScanSettings(fallback.scan, partial.scan),
    cleanup: normalizeCleanupSettings(fallback.cleanup, partial.cleanup),
    engine: normalizeEngineSettings(partial.engine),
    quality: normalizeQualitySettings(partial.quality),
    musicbrainz: normalizeMusicBrainzSettings(partial.musicbrainz),
    soulseek: normalizeSoulseekSettings(partial.soulseek)
  };
}

const providerIdChoices: CatalogProviderId[] = ["youtube", "jiosaavn", "soulseek"];
const qualityCodecFamilies: QualityCodecFamily[] = ["opus", "vorbis", "aac", "mp3", "other"];

function normalizeEngineSettings(partial: Partial<EngineSettings> | undefined): EngineSettings {
  const autoAcceptScore = clampInteger(partial?.autoAcceptScore, 50, 100, defaultEngineSettings.autoAcceptScore);
  const priority = Array.isArray(partial?.sourcePriority)
    ? partial.sourcePriority.filter((value): value is CatalogProviderId => providerIdChoices.includes(value))
    : [];

  return {
    autoAcceptScore,
    // Review must sit below auto-accept, otherwise nothing could ever wait for review.
    reviewScore: Math.min(autoAcceptScore - 1, clampInteger(partial?.reviewScore, 30, 99, defaultEngineSettings.reviewScore)),
    verifyDuration: typeof partial?.verifyDuration === "boolean" ? partial.verifyDuration : defaultEngineSettings.verifyDuration,
    verifyFingerprint:
      typeof partial?.verifyFingerprint === "boolean" ? partial.verifyFingerprint : defaultEngineSettings.verifyFingerprint,
    sourcePriority: [...new Set([...priority, ...defaultEngineSettings.sourcePriority])],
    disabledSources: Array.isArray(partial?.disabledSources)
      ? [...new Set(partial.disabledSources.filter((value): value is CatalogProviderId => providerIdChoices.includes(value)))]
      : [],
    wantedEnabled: typeof partial?.wantedEnabled === "boolean" ? partial.wantedEnabled : defaultEngineSettings.wantedEnabled,
    wantedIntervalMinutes: clampInteger(partial?.wantedIntervalMinutes, 10, 1440, defaultEngineSettings.wantedIntervalMinutes),
    followCheckHours: clampInteger(partial?.followCheckHours, 1, 168, defaultEngineSettings.followCheckHours),
    autoDownloadFollowedReleases:
      typeof partial?.autoDownloadFollowedReleases === "boolean"
        ? partial.autoDownloadFollowedReleases
        : defaultEngineSettings.autoDownloadFollowedReleases
  };
}

function normalizeSoulseekSettings(partial: Partial<SoulseekSettings> | undefined): SoulseekSettings {
  const acceptedAt = typeof partial?.sharingAcceptedAt === "string" && partial.sharingAcceptedAt ? partial.sharingAcceptedAt : null;
  return {
    enabled: partial?.enabled === true && acceptedAt !== null,
    sharingAcceptedAt: acceptedAt,
    // Soulseek has no sign-up: a new name becomes an account the first time it logs in.
    username: validSoulseekCredential(partial?.username) ?? `naviclean-${randomBytes(5).toString("hex")}`,
    password: validSoulseekCredential(partial?.password) ?? randomBytes(18).toString("base64url"),
    apiKey: typeof partial?.apiKey === "string" && partial.apiKey.length >= 32 ? partial.apiKey : randomBytes(32).toString("hex"),
    uploadSlots: clampInteger(partial?.uploadSlots, 1, 20, defaultSoulseekUploadSlots),
    uploadSpeedLimitKiB: clampInteger(partial?.uploadSpeedLimitKiB, 0, 1_000_000, defaultSoulseekUploadSpeedLimitKiB)
  };
}

function validSoulseekCredential(value: unknown) {
  return typeof value === "string" && /^[\x21-\x7e]{1,30}$/.test(value) ? value : undefined;
}

function normalizeQualitySettings(partial: Partial<QualitySettings> | undefined): QualitySettings {
  const values = partial?.minimumBitrateKbps ?? ({} as Partial<Record<QualityCodecFamily, number>>);
  return {
    minimumBitrateKbps: Object.fromEntries(
      qualityCodecFamilies.map((family) => [
        family,
        clampInteger(values[family], 0, 320, defaultQualitySettings.minimumBitrateKbps[family])
      ])
    ) as Record<QualityCodecFamily, number>
  };
}

function normalizeMusicBrainzSettings(partial: Partial<MusicBrainzSettings> | undefined): MusicBrainzSettings {
  return {
    textSearchEnabled:
      typeof partial?.textSearchEnabled === "boolean" ? partial.textSearchEnabled : defaultMusicBrainzSettings.textSearchEnabled,
    maxTextLookupsPerScan: clampInteger(
      partial?.maxTextLookupsPerScan,
      0,
      5000,
      defaultMusicBrainzSettings.maxTextLookupsPerScan
    ),
    catalogSource: partial?.catalogSource === "spotify" ? "spotify" : "musicbrainz"
  };
}

function normalizeNamingSettings(
  fallback: NamingSettings,
  partial: Partial<NamingSettings> | undefined
): NamingSettings {
  // Older settings files may still carry the removed template fields; only the paths are kept.
  return {
    libraryPath: nonEmptyString(partial?.libraryPath) ?? fallback.libraryPath,
    recycleBinPath: nonEmptyString(partial?.recycleBinPath) ?? fallback.recycleBinPath
  };
}

function nonEmptyString(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function normalizeCatalogSettings(
  partial: Partial<PrivateSettings["catalog"]> | undefined
): PrivateSettings["catalog"] {
  const spotify: Partial<PrivateSettings["catalog"]["spotify"]> = partial?.spotify ?? {};
  const providers: Partial<PrivateSettings["catalog"]["providers"]> = partial?.providers ?? {};
  const discovery: Partial<PrivateSettings["catalog"]["discovery"]> = partial?.discovery ?? {};

  return {
    spotify: {
      enabled: typeof spotify.enabled === "boolean" ? spotify.enabled : defaultCatalog.spotify.enabled,
      clientId:
        typeof spotify.clientId === "string"
          ? spotify.clientId.trim()
          : defaultCatalog.spotify.clientId,
      clientSecret:
        typeof spotify.clientSecret === "string"
          ? spotify.clientSecret
          : defaultCatalog.spotify.clientSecret,
      market: normalizeSpotifyMarket(spotify.market, defaultCatalog.spotify.market)
    },
    providers: {
      maxConcurrentDownloads: clampInteger(
        providers.maxConcurrentDownloads,
        1,
        3,
        defaultCatalog.providers.maxConcurrentDownloads
      ),
      opusQuality: normalizeChoice(
        providers.opusQuality,
        [160, 192, 256] as const,
        defaultCatalog.providers.opusQuality
      ),
      mp3FallbackEnabled:
        typeof providers.mp3FallbackEnabled === "boolean"
          ? providers.mp3FallbackEnabled
          : defaultCatalog.providers.mp3FallbackEnabled,
      mp3FallbackQuality: normalizeChoice(
        providers.mp3FallbackQuality,
        [192, 256, 320] as const,
        defaultCatalog.providers.mp3FallbackQuality
      )
    },
    discovery: {
      requestsPerMinute: clampInteger(
        discovery.requestsPerMinute,
        10,
        60,
        defaultCatalog.discovery.requestsPerMinute
      )
    }
  };
}

function normalizeIdentificationSettings(
  partial: Partial<PrivateSettings["identification"]> | undefined
): PrivateSettings["identification"] {
  return {
    acoustIdEnabled:
      typeof partial?.acoustIdEnabled === "boolean" ? partial.acoustIdEnabled : defaultIdentification.acoustIdEnabled,
    acoustIdApiKey:
      typeof partial?.acoustIdApiKey === "string" ? partial.acoustIdApiKey.trim() : defaultIdentification.acoustIdApiKey,
    useEmbeddedTagsAsHints:
      typeof partial?.useEmbeddedTagsAsHints === "boolean"
        ? partial.useEmbeddedTagsAsHints
        : defaultIdentification.useEmbeddedTagsAsHints,
    usePathAsHints:
      typeof partial?.usePathAsHints === "boolean" ? partial.usePathAsHints : defaultIdentification.usePathAsHints,
    autoAcceptUniqueFingerprintMatches:
      typeof partial?.autoAcceptUniqueFingerprintMatches === "boolean"
        ? partial.autoAcceptUniqueFingerprintMatches
        : defaultIdentification.autoAcceptUniqueFingerprintMatches,
    requireReviewBeforeFileChanges:
      typeof partial?.requireReviewBeforeFileChanges === "boolean"
        ? partial.requireReviewBeforeFileChanges
        : defaultIdentification.requireReviewBeforeFileChanges
  };
}

function normalizeScanSettings(
  fallback: PrivateSettings["scan"],
  partial: Partial<PrivateSettings["scan"]> | undefined
): PrivateSettings["scan"] {
  return {
    extensions: normalizeExtensions(partial?.extensions || fallback.extensions),
    autoScanEnabled:
      typeof partial?.autoScanEnabled === "boolean" ? partial.autoScanEnabled : fallback.autoScanEnabled,
    autoScanTime: normalizeAutoScanTime(partial?.autoScanTime, fallback.autoScanTime)
  };
}

function normalizeCleanupSettings(
  fallback: PrivateSettings["cleanup"],
  partial: Partial<PrivateSettings["cleanup"]> | undefined
): PrivateSettings["cleanup"] {
  return {
    emptyFolderExclusions: normalizeRelativeFolderExclusions(
      partial?.emptyFolderExclusions ?? fallback.emptyFolderExclusions
    )
  };
}

function normalizeSpotifyMarket(value: unknown, fallback: string) {
  const market = typeof value === "string" ? value.trim().toUpperCase() : "";
  return /^[A-Z]{2}$/.test(market) ? market : fallback;
}

function normalizeAutoScanTime(value: unknown, fallback: string) {
  const time = typeof value === "string" ? value.trim() : "";
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(time) ? time : fallback;
}

function clampInteger(value: unknown, min: number, max: number, fallback: number) {
  const parsed = Number(value);
  return Number.isInteger(parsed) ? Math.min(max, Math.max(min, parsed)) : fallback;
}

function normalizeChoice<const T extends readonly number[]>(
  value: unknown,
  choices: T,
  fallback: T[number]
): T[number] {
  const parsed = Number(value);
  return choices.includes(parsed as T[number]) ? (parsed as T[number]) : fallback;
}

function normalizeExtensions(extensions: string[]) {
  const normalized = extensions
    .map((extension) => extension.trim().toLowerCase())
    .filter(Boolean)
    .map((extension) => (extension.startsWith(".") ? extension : `.${extension}`));

  return Array.from(new Set(normalized));
}

function normalizeRelativeFolderExclusions(paths: unknown) {
  if (!Array.isArray(paths)) {
    return [];
  }

  const normalized = paths
    .map((value) => (typeof value === "string" ? value : ""))
    .map((value) => value.replace(/\\/g, "/").replace(/\/+/g, "/").trim())
    .map((value) => value.replace(/^\/+/, "").replace(/\/+$/, ""))
    .filter((value) => value && value !== ".")
    .filter((value) => !value.split("/").some((segment) => segment === ".."));

  return Array.from(new Set(normalized));
}

function trimTrailingSlash(value: string) {
  return value.replace(/\/+$/, "");
}

function getFallbackPasswordHash() {
  fallbackPasswordHash ??= bcrypt.hashSync("admin", 12);
  return fallbackPasswordHash;
}
