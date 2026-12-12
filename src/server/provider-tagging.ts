import fs from "node:fs/promises";
import path from "node:path";
import { execFileAsync, type CatalogProviderTrack } from "./providers.js";
import { trackKeepMetadataTagsForSpotifyTrack } from "./trackkeep.js";

/**
 * Tags and artwork for downloaded files: ffmpeg metadata arguments (including the TrackKeep
 * identity tags), FLAC/Ogg picture blocks, and fetching cover art next to a staged file.
 */

export function providerMetadataArgsForSpotifyTrack(track: CatalogProviderTrack) {
  const releaseDate = track.albumReleaseDate || (track.albumReleaseYear ? String(track.albumReleaseYear) : "");
  const metadataArgs = [
    "-metadata",
    `title=${track.name}`,
    "-metadata",
    `artist=${track.artists.join("; ")}`,
    "-metadata",
    `album=${track.album}`,
    "-metadata",
    `album_artist=${track.albumArtist}`,
    "-metadata",
    `track=${track.trackNumber}`,
    "-metadata",
    `disc=${track.discNumber}`
  ];

  if (track.isrc) {
    metadataArgs.push("-metadata", `isrc=${track.isrc}`);
  }

  if (releaseDate) {
    metadataArgs.push("-metadata", `date=${releaseDate}`);
    metadataArgs.push("-metadata", `releasedate=${releaseDate}`);
  }

  if (track.albumType.trim().toLowerCase() === "compilation") {
    metadataArgs.push("-metadata", "compilation=1");
  }

  if (track.spotifyUrl) {
    metadataArgs.push("-metadata", `comment=Spotify metadata: ${track.spotifyUrl}`);
  }

  for (const tag of trackKeepMetadataTagsForSpotifyTrack({
    albumId: track.albumId,
    isrc: track.isrc,
    trackId: track.id
  })) {
    metadataArgs.push("-metadata", `${tag.key}=${tag.value}`);
  }

  return metadataArgs;
}

export async function writeTaggedAudioFile(
  filePath: string,
  tempPath: string,
  metadataArgs: string[],
  coverPath: string | null
) {
  const isOpus = path.extname(tempPath).toLowerCase() === ".opus";
  const pictureMetadataPath = coverPath && isOpus
    ? await writeOggOpusPictureMetadataFile(tempPath, coverPath)
    : null;

  try {
    await execFileAsync(
      "ffmpeg",
      [
        "-y",
        "-i",
        filePath,
        ...(pictureMetadataPath ? ["-f", "ffmetadata", "-i", pictureMetadataPath] : []),
        ...(coverPath && !isOpus ? ["-i", coverPath] : []),
        "-map",
        "0:a:0",
        ...(coverPath && !isOpus ? ["-map", "1:v:0"] : []),
        "-map_metadata",
        pictureMetadataPath ? "1" : "-1",
        "-map_metadata:s:a:0",
        "-1",
        "-c:a",
        "copy",
        ...(coverPath && !isOpus
          ? [
              "-c:v",
              "mjpeg",
              "-disposition:v:0",
              "attached_pic",
              "-metadata:s:v",
              "title=Album cover",
              "-metadata:s:v",
              "comment=Cover (front)"
            ]
          : []),
        ...(path.extname(tempPath).toLowerCase() === ".mp3" ? ["-id3v2_version", "3"] : []),
        ...metadataArgs,
        tempPath
      ],
      {
        maxBuffer: 1024 * 1024 * 2,
        timeout: 60_000
      }
    );
  } finally {
    if (pictureMetadataPath) {
      await fs.rm(pictureMetadataPath, { force: true }).catch(() => undefined);
    }
  }
}

export async function writeOggOpusPictureMetadataFile(audioTempPath: string, coverPath: string) {
  const parsedPath = path.parse(audioTempPath);
  const metadataPath = path.join(parsedPath.dir, `${parsedPath.name}.naviclean-picture.ffmetadata`);
  const pictureBlock = await flacPictureBlockBase64(coverPath);
  await fs.writeFile(
    metadataPath,
    [";FFMETADATA1", `METADATA_BLOCK_PICTURE=${escapeFfmetadataValue(pictureBlock)}`, ""].join("\n"),
    "utf8"
  );
  return metadataPath;
}

function escapeFfmetadataValue(value: string) {
  return value.replaceAll("\\", "\\\\").replaceAll("\n", "\\\n").replaceAll("=", "\\=").replaceAll(";", "\\;").replaceAll("#", "\\#");
}

async function flacPictureBlockBase64(coverPath: string) {
  const imageBytes = await fs.readFile(coverPath);
  const mimeBytes = Buffer.from(coverMimeType(coverPath), "utf8");
  const descriptionBytes = Buffer.from("Cover (front)", "utf8");
  return Buffer.concat([
    uint32Be(3), uint32Be(mimeBytes.length), mimeBytes,
    uint32Be(descriptionBytes.length), descriptionBytes,
    uint32Be(0), uint32Be(0), uint32Be(0), uint32Be(0),
    uint32Be(imageBytes.length), imageBytes
  ]).toString("base64");
}

function coverMimeType(coverPath: string) {
  const extension = path.extname(coverPath).toLowerCase();
  return extension === ".png" ? "image/png" : extension === ".webp" ? "image/webp" : "image/jpeg";
}

function uint32Be(value: number) {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

/** Downloads cover art next to a staged file; returns null when artwork is unavailable. */
export async function downloadCoverImage(directory: string, fileBase: string, imageUrl: string | null) {
  if (!imageUrl) {
    return null;
  }

  let url: URL;

  try {
    url = new URL(imageUrl);
  } catch {
    return null;
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return null;
  }

  try {
    const response = await fetch(url, {
      headers: { "User-Agent": "NaviClean/0.7 ( https://github.com/Network-28/NaviClean )" },
      redirect: "follow",
      signal: AbortSignal.timeout(15_000)
    });

    if (!response.ok) {
      return null;
    }

    const contentType = response.headers.get("content-type") ?? "";

    if (contentType && !contentType.toLowerCase().startsWith("image/")) {
      return null;
    }

    const bytes = Buffer.from(await response.arrayBuffer());

    if (!bytes.length) {
      return null;
    }

    const coverPath = path.join(directory, `${fileBase}.naviclean-cover${coverExtension(contentType)}`);
    await fs.writeFile(coverPath, bytes);

    return coverPath;
  } catch {
    return null;
  }
}

function coverExtension(contentType: string) {
  const normalizedContentType = contentType.toLowerCase();

  if (normalizedContentType.includes("png")) {
    return ".png";
  }

  if (normalizedContentType.includes("webp")) {
    return ".webp";
  }

  return ".jpg";
}
