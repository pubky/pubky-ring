import * as RNFS from '@dr.pogodin/react-native-fs';
import {
	FilterMode,
	ImageFormat,
	MipmapMode,
	Skia,
	type SkImage,
	type SkSurface,
} from '@shopify/react-native-skia';
import { publicGetBytes, publicStats, type PubkyError } from '@synonymdev/react-native-pubky';
import { Buffer } from 'buffer';
import type { Dispatch } from 'redux';
import { defaultProfile } from '../store/shapes/pubky.ts';
import { setImage } from '../store/slices/pubkysSlice.ts';
import type { TProfile, TPubkys } from '../types/pubky.ts';
import { getAllPubkysFromStore, getIsOnline } from './store-helpers.ts';

export const MAX_PROFILE_BYTES = 64 * 1024;
export const MAX_AVATAR_BYTES = 5 * 1024 * 1024;
export const AVATAR_THUMBNAIL_MAX_PX = 256;
export const SNAPSHOT_AVATAR_MAX_PX = 64;
export const MAX_SNAPSHOT_AVATAR_BYTES = 32 * 1024;
export const AVATAR_REFRESH_TTL_MS = 6 * 60 * 60 * 1000;
export const AVATAR_TRANSIENT_FAILURE_TTL_MS = 60 * 1000;

const MAX_IMAGE_URI_CODE_POINTS = 300;
const JPEG_THUMBNAIL_QUALITY = 85;
const SNAPSHOT_JPEG_QUALITY = 80;
const AVATAR_CACHE_DIR_NAME = 'pubky-avatars';

// Canonical social-specs v1 BLAKE3 hash ID: 26 uppercase Crockford base32 characters,
// encoding 128 bits (the trailing 2 padding bits force the final symbol into [048CGMRW]).
const V1_FILE_NAME_RE = /^([0-9A-HJKMNP-TV-Z]{25}[048CGMRW])\.([a-z0-9]+)$/;
const ALLOWED_V1_AVATAR_EXTENSIONS = new Set(['jpg', 'png', 'gif', 'webp', 'bin']);
const CONTROL_OR_WHITESPACE_RE = /[\u0000-\u001f\u007f\s]/;

export type DetectedImageType = {
	mimeType: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
	ext: 'jpg' | 'png' | 'gif' | 'webp';
};

export type ParsedV1ImageUri = {
	uri: string;
	owner: string;
	hash: string;
	ext: string;
};

export type V1ProfileFetchResult =
	| { status: 'ok'; profile: TProfile }
	| { status: 'missing' }
	| { status: 'invalid' }
	| { status: 'transient_error'; message: string };

type AvatarRefreshState = {
	checkedAt: number;
	ttlMs: number;
	failedImageUri?: string;
};

const refreshStates = new Map<string, AvatarRefreshState>();
const inFlightRefreshes = new Map<string, Promise<string>>();
const externalAvatarUris = new Map<string, string>();
const externalAvatarListeners = new Set<() => void>();
const recoveredBrokenUris = new Set<string>();
const pubkyCacheEpochs = new Map<string, number>();
let globalCacheEpoch = 0;

export const normalizeAvatarPubky = (pubky: string): string => {
	const trimmed = pubky.trim();
	return trimmed.startsWith('pk:') ? trimmed.slice(3).trim() : trimmed;
};

export const buildV1ProfileUrl = (pubky: string): string =>
	`pubky://${normalizeAvatarPubky(pubky)}/pub/social/v1/profile.json`;

export const getAvatarCacheDir = (): string => `${RNFS.CachesDirectoryPath}/${AVATAR_CACHE_DIR_NAME}`;

const filePathToUri = (filePath: string): string =>
	filePath.startsWith('file://') ? filePath : `file://${filePath}`;

const fileUriToPath = (fileUri: string): string | null => {
	if (!fileUri) return null;
	if (fileUri.startsWith('file://')) {
		return fileUri.slice('file://'.length);
	}
	return fileUri.startsWith('/') ? fileUri : null;
};

export const findStoreKeyForPubky = (pubkys: TPubkys, pubky: string): string | undefined => {
	if (pubky in pubkys) return pubky;
	const canonical = normalizeAvatarPubky(pubky);
	if (canonical in pubkys) return canonical;
	const prefixed = `pk:${canonical}`;
	if (prefixed in pubkys) return prefixed;
	return undefined;
};

const isOnlineNow = (): boolean => (typeof getIsOnline === 'function' ? getIsOnline() : true);

const getStorePubkysSafely = (): TPubkys =>
	typeof getAllPubkysFromStore === 'function' ? getAllPubkysFromStore() : {};

const notifyExternalAvatarListeners = (): void => {
	for (const listener of externalAvatarListeners) {
		listener();
	}
};

export const getExternalAvatarUri = (pubky: string): string => {
	const canonical = normalizeAvatarPubky(pubky);
	if (!canonical) return '';
	return externalAvatarUris.get(canonical) ?? '';
};

export const subscribeExternalAvatars = (listener: () => void): (() => void) => {
	externalAvatarListeners.add(listener);
	return () => {
		externalAvatarListeners.delete(listener);
	};
};

const setExternalAvatarUri = (canonicalPubky: string, uri: string): void => {
	const current = externalAvatarUris.get(canonicalPubky) ?? '';
	if (current === uri) return;
	if (uri) {
		externalAvatarUris.set(canonicalPubky, uri);
	} else {
		externalAvatarUris.delete(canonicalPubky);
	}
	notifyExternalAvatarListeners();
};

const bumpPubkyEpoch = (canonicalPubky: string): void => {
	pubkyCacheEpochs.set(canonicalPubky, (pubkyCacheEpochs.get(canonicalPubky) ?? 0) + 1);
};

const isEpochCurrent = (canonicalPubky: string, capturedGlobal: number, capturedPubky: number): boolean =>
	globalCacheEpoch === capturedGlobal && (pubkyCacheEpochs.get(canonicalPubky) ?? 0) === capturedPubky;

/**
 * Validates a social-specs v1 profile `image` URI.
 * Only accepts canonical `pubky://{owner}/pub/social/v1/files/{hash}.{ext}` URIs
 * belonging to `ownerPubky`, rejecting cross-user links, web URLs, `/priv/` paths,
 * v0 `/pub/pubky.app/` paths, and non-raster file extensions such as `.svg`.
 */
export const parseV1ProfileImageUri = (imageUri: unknown, ownerPubky: string): ParsedV1ImageUri | null => {
	if (typeof imageUri !== 'string' || imageUri.length === 0) {
		return null;
	}
	if (Array.from(imageUri).length > MAX_IMAGE_URI_CODE_POINTS) {
		return null;
	}
	if (CONTROL_OR_WHITESPACE_RE.test(imageUri)) {
		return null;
	}
	if (!imageUri.startsWith('pubky://')) {
		return null;
	}

	const canonicalOwner = normalizeAvatarPubky(ownerPubky);
	if (!canonicalOwner) {
		return null;
	}

	const remainder = imageUri.slice('pubky://'.length);
	const slashIndex = remainder.indexOf('/');
	if (slashIndex <= 0) {
		return null;
	}

	const host = remainder.slice(0, slashIndex);
	if (host.includes('@') || host.includes(':') || host !== canonicalOwner) {
		return null;
	}

	const path = remainder.slice(slashIndex + 1);
	if (!path || path.includes('%') || path.includes('?') || path.includes('#')) {
		return null;
	}

	const segments = path.split('/');
	if (
		segments.length !== 5 ||
		segments[0] !== 'pub' ||
		segments[1] !== 'social' ||
		segments[2] !== 'v1' ||
		segments[3] !== 'files'
	) {
		return null;
	}

	const match = V1_FILE_NAME_RE.exec(segments[4]);
	if (!match) {
		return null;
	}

	const [, hash, ext] = match;
	if (!ALLOWED_V1_AVATAR_EXTENSIONS.has(ext)) {
		return null;
	}

	return {
		uri: imageUri,
		owner: host,
		hash,
		ext,
	};
};

/**
 * Inspects file magic bytes to verify the real raster image format rather than trusting
 * the URI extension or HTTP headers. Rejects SVG, HTML, JSON, and arbitrary binary payloads.
 */
export const detectRasterImageType = (bytes: Uint8Array): DetectedImageType | null => {
	if (bytes.length < 4) {
		return null;
	}

	// JPEG: FF D8 FF
	if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return { mimeType: 'image/jpeg', ext: 'jpg' };
	}

	// PNG: 89 50 4E 47 0D 0A 1A 0A
	if (
		bytes.length >= 8 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47 &&
		bytes[4] === 0x0d &&
		bytes[5] === 0x0a &&
		bytes[6] === 0x1a &&
		bytes[7] === 0x0a
	) {
		return { mimeType: 'image/png', ext: 'png' };
	}

	// GIF: GIF87a or GIF89a
	if (
		bytes.length >= 6 &&
		bytes[0] === 0x47 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x38 &&
		(bytes[4] === 0x37 || bytes[4] === 0x39) &&
		bytes[5] === 0x61
	) {
		return { mimeType: 'image/gif', ext: 'gif' };
	}

	// WebP: RIFF....WEBP
	if (
		bytes.length >= 12 &&
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x45 &&
		bytes[10] === 0x50 &&
		bytes[11] === 0x56
	) {
		return { mimeType: 'image/webp', ext: 'webp' };
	}

	return null;
};

const parseContentLength = (raw: string | undefined): number | null => {
	if (raw === undefined || raw === null || raw === '') {
		return null;
	}
	if (!/^\d+$/.test(raw.trim())) {
		return Number.NaN;
	}
	const parsed = Number.parseInt(raw.trim(), 10);
	return Number.isSafeInteger(parsed) ? parsed : Number.NaN;
};

const isNotFoundPubkyError = (error: unknown): boolean => {
	if (!error || typeof error !== 'object') {
		return false;
	}
	const pubkyErr = error as Partial<PubkyError> & { message?: unknown };
	if (pubkyErr.status === 404 || pubkyErr.status === 410) {
		return true;
	}
	if (typeof pubkyErr.message === 'string') {
		const lower = pubkyErr.message.toLowerCase();
		return lower.includes('404') || lower.includes('not found');
	}
	return false;
};

const isOversizedPubkyError = (error: unknown): boolean => {
	if (!error || typeof error !== 'object') {
		return false;
	}
	const pubkyErr = error as Partial<PubkyError>;
	return pubkyErr.kind === 'oversized';
};

const decodeBase64Bounded = (base64: string, maxBytes: number): Uint8Array | null => {
	if (typeof base64 !== 'string' || base64.length === 0) {
		return null;
	}
	const trimmed = base64.trim();
	const estimatedBytes = Math.floor((trimmed.length * 3) / 4);
	if (estimatedBytes > maxBytes + 3) {
		return null;
	}
	const decoded = new Uint8Array(Buffer.from(trimmed, 'base64'));
	if (decoded.length === 0 || decoded.length > maxBytes) {
		return null;
	}
	return decoded;
};

const getErrorMessageText = (error: unknown): string => {
	if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
		return error.message;
	}
	return typeof error === 'string' ? error : 'Unknown error';
};

/**
 * Fetches and validates a user's social-specs v1 profile from
 * `pubky://{pubky}/pub/social/v1/profile.json`.
 */
export const fetchV1Profile = async (pubky: string): Promise<V1ProfileFetchResult> => {
	const canonicalPubky = normalizeAvatarPubky(pubky);
	if (!canonicalPubky) {
		return { status: 'invalid' };
	}

	const profileUrl = buildV1ProfileUrl(canonicalPubky);
	try {
		const statsRes = await publicStats(profileUrl);
		if (statsRes.isErr()) {
			if (isNotFoundPubkyError(statsRes.error)) {
				return { status: 'missing' };
			}
			return { status: 'transient_error', message: getErrorMessageText(statsRes.error) };
		}
		if (statsRes.value === null) {
			return { status: 'missing' };
		}
		const declaredLength = parseContentLength(statsRes.value.contentLength);
		if (declaredLength !== null && (Number.isNaN(declaredLength) || declaredLength > MAX_PROFILE_BYTES)) {
			return { status: 'invalid' };
		}

		const bytesRes = await publicGetBytes(profileUrl);
		if (bytesRes.isErr()) {
			if (isNotFoundPubkyError(bytesRes.error)) {
				return { status: 'missing' };
			}
			if (isOversizedPubkyError(bytesRes.error)) {
				return { status: 'invalid' };
			}
			return { status: 'transient_error', message: getErrorMessageText(bytesRes.error) };
		}

		const bytes = decodeBase64Bounded(bytesRes.value, MAX_PROFILE_BYTES);
		if (!bytes) {
			return { status: 'invalid' };
		}

		const parsed: unknown = JSON.parse(Buffer.from(bytes).toString('utf8'));
		if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
			return { status: 'invalid' };
		}

		const record = parsed as Record<string, unknown>;
		const links = Array.isArray(record.links)
			? record.links.filter(
					(entry): entry is { title: string; url: string } =>
						!!entry &&
						typeof entry === 'object' &&
						typeof (entry as Record<string, unknown>).title === 'string' &&
						typeof (entry as Record<string, unknown>).url === 'string',
				)
			: defaultProfile.links;

		const profile: TProfile = {
			name: typeof record.name === 'string' ? record.name : defaultProfile.name,
			bio: typeof record.bio === 'string' ? record.bio : defaultProfile.bio,
			image: typeof record.image === 'string' ? record.image : '',
			links,
		};

		return { status: 'ok', profile };
	} catch {
		return { status: 'invalid' };
	}
};

/**
 * Decodes, centre-crops, and downscales a verified raster image onto a CPU-backed Skia surface.
 * Re-encoding strips image metadata and guarantees a bounded square thumbnail on disk.
 */
export const createAvatarThumbnail = (
	bytes: Uint8Array,
	detected: DetectedImageType,
	maxDimension: number = AVATAR_THUMBNAIL_MAX_PX,
	options?: { forceJpeg?: boolean; jpegQuality?: number },
): { bytes: Uint8Array; ext: 'jpg' | 'png' } | null => {
	const skData = Skia.Data.fromBytes(bytes);
	let decoded: SkImage | null = null;
	let surface: SkSurface | null = null;
	let snapshot: SkImage | null = null;

	try {
		decoded = Skia.Image.MakeImageFromEncoded(skData);
		if (!decoded) {
			return null;
		}
		const srcW = decoded.width();
		const srcH = decoded.height();
		if (srcW <= 0 || srcH <= 0) {
			return null;
		}

		const side = Math.min(srcW, srcH);
		const srcX = Math.floor((srcW - side) / 2);
		const srcY = Math.floor((srcH - side) / 2);
		const targetSize = Math.max(1, Math.min(maxDimension, side));

		surface = Skia.Surface.Make(targetSize, targetSize);
		if (!surface) {
			return null;
		}

		const canvas = surface.getCanvas();
		canvas.drawImageRectOptions(
			decoded,
			Skia.XYWHRect(srcX, srcY, side, side),
			Skia.XYWHRect(0, 0, targetSize, targetSize),
			FilterMode.Linear,
			MipmapMode.None,
			null,
		);
		surface.flush();
		snapshot = surface.makeImageSnapshot();
		if (!snapshot) {
			return null;
		}

		const encodeAsJpeg = options?.forceJpeg || detected.mimeType === 'image/jpeg';
		const encoded = encodeAsJpeg
			? snapshot.encodeToBytes(ImageFormat.JPEG, options?.jpegQuality ?? JPEG_THUMBNAIL_QUALITY)
			: snapshot.encodeToBytes(ImageFormat.PNG, 100);
		if (!encoded || encoded.length === 0) {
			return null;
		}

		return {
			bytes: encoded,
			ext: encodeAsJpeg ? 'jpg' : 'png',
		};
	} catch {
		return null;
	} finally {
		snapshot?.dispose?.();
		surface?.dispose?.();
		decoded?.dispose?.();
		skData?.dispose?.();
	}
};

const ensureAvatarCacheDir = async (): Promise<string> => {
	const dir = getAvatarCacheDir();
	try {
		if (!(await RNFS.exists(dir))) {
			await RNFS.mkdir(dir);
		}
	} catch {
		// Directory may have been created concurrently.
	}
	return dir;
};

const findCachedAvatarFileForHash = async (canonicalPubky: string, hash: string): Promise<string | null> => {
	const dir = getAvatarCacheDir();
	for (const ext of ['jpg', 'png'] as const) {
		const candidate = `${dir}/${canonicalPubky}-${hash}.${ext}`;
		try {
			if (await RNFS.exists(candidate)) {
				return candidate;
			}
		} catch {
			// Ignore stat errors and treat as uncached.
		}
	}
	return null;
};

const removeCachedFilesForPubky = async (canonicalPubky: string, keepFileName?: string): Promise<void> => {
	const dir = getAvatarCacheDir();
	try {
		if (!(await RNFS.exists(dir))) {
			return;
		}
		const entries = await RNFS.readDir(dir);
		const prefix = `${canonicalPubky}-`;
		await Promise.all(
			entries
				.filter(entry => entry.name.startsWith(prefix) && entry.name !== keepFileName)
				.map(entry => RNFS.unlink(entry.path).catch(() => undefined)),
		);
	} catch {
		// Best-effort cache cleanup.
	}
};

const writeAvatarThumbnailToDisk = async ({
	canonicalPubky,
	hash,
	thumbnail,
}: {
	canonicalPubky: string;
	hash: string;
	thumbnail: { bytes: Uint8Array; ext: 'jpg' | 'png' };
}): Promise<string> => {
	const dir = await ensureAvatarCacheDir();
	const finalFileName = `${canonicalPubky}-${hash}.${thumbnail.ext}`;
	const finalPath = `${dir}/${finalFileName}`;
	const tempPath = `${finalPath}.tmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

	const base64 = Buffer.from(thumbnail.bytes).toString('base64');
	await RNFS.writeFile(tempPath, base64, 'base64');
	try {
		if (await RNFS.exists(finalPath)) {
			await RNFS.unlink(finalPath).catch(() => undefined);
		}
		await RNFS.moveFile(tempPath, finalPath);
	} catch (error) {
		await RNFS.unlink(tempPath).catch(() => undefined);
		throw error;
	}

	await removeCachedFilesForPubky(canonicalPubky, finalFileName);
	return filePathToUri(finalPath);
};

type DownloadImageResult =
	| { status: 'ok'; bytes: Uint8Array; detected: DetectedImageType }
	| { status: 'permanent_error' }
	| { status: 'transient_error' };

const downloadV1AvatarImage = async (imageUri: string): Promise<DownloadImageResult> => {
	try {
		const statsRes = await publicStats(imageUri);
		if (statsRes.isErr()) {
			if (isNotFoundPubkyError(statsRes.error)) {
				return { status: 'permanent_error' };
			}
			return { status: 'transient_error' };
		}
		if (statsRes.value === null) {
			return { status: 'permanent_error' };
		}

		const declaredLength = parseContentLength(statsRes.value.contentLength);
		if (
			declaredLength !== null &&
			(Number.isNaN(declaredLength) || declaredLength <= 0 || declaredLength > MAX_AVATAR_BYTES)
		) {
			return { status: 'permanent_error' };
		}

		const bytesRes = await publicGetBytes(imageUri);
		if (bytesRes.isErr()) {
			if (isNotFoundPubkyError(bytesRes.error) || isOversizedPubkyError(bytesRes.error)) {
				return { status: 'permanent_error' };
			}
			return { status: 'transient_error' };
		}

		const bytes = decodeBase64Bounded(bytesRes.value, MAX_AVATAR_BYTES);
		if (!bytes) {
			return { status: 'permanent_error' };
		}

		const detected = detectRasterImageType(bytes);
		if (!detected) {
			return { status: 'permanent_error' };
		}

		return { status: 'ok', bytes, detected };
	} catch {
		return { status: 'transient_error' };
	}
};

const applyAvatarUri = ({
	canonicalPubky,
	uri,
	dispatch,
	external,
}: {
	canonicalPubky: string;
	uri: string;
	dispatch?: Dispatch;
	external: boolean;
}): void => {
	if (uri) {
		recoveredBrokenUris.delete(uri);
	}
	if (external) {
		setExternalAvatarUri(canonicalPubky, uri);
	}
	if (!dispatch) {
		return;
	}
	const pubkys = getStorePubkysSafely();
	const storeKey = findStoreKeyForPubky(pubkys, canonicalPubky);
	if (!storeKey) {
		return;
	}
	if ((pubkys[storeKey]?.image ?? '') !== uri) {
		dispatch(setImage({ pubky: storeKey, image: uri }));
	}
};

const clearAvatarStateAndCache = async ({
	canonicalPubky,
	dispatch,
	external,
}: {
	canonicalPubky: string;
	dispatch?: Dispatch;
	external: boolean;
}): Promise<void> => {
	await removeCachedFilesForPubky(canonicalPubky);
	applyAvatarUri({ canonicalPubky, uri: '', dispatch, external });
};

const applyFetchedProfileAvatar = async ({
	canonicalPubky,
	profileResult,
	dispatch,
	external,
	force,
	capturedGlobalEpoch,
	capturedPubkyEpoch,
}: {
	canonicalPubky: string;
	profileResult: V1ProfileFetchResult;
	dispatch?: Dispatch;
	external: boolean;
	force: boolean;
	capturedGlobalEpoch: number;
	capturedPubkyEpoch: number;
}): Promise<string> => {
	const now = Date.now();
	if (!isEpochCurrent(canonicalPubky, capturedGlobalEpoch, capturedPubkyEpoch)) {
		return '';
	}

	if (profileResult.status === 'transient_error') {
		refreshStates.set(canonicalPubky, {
			checkedAt: now,
			ttlMs: AVATAR_TRANSIENT_FAILURE_TTL_MS,
		});
		return '';
	}

	if (profileResult.status === 'missing' || profileResult.status === 'invalid') {
		await clearAvatarStateAndCache({ canonicalPubky, dispatch, external });
		refreshStates.set(canonicalPubky, {
			checkedAt: now,
			ttlMs: AVATAR_REFRESH_TTL_MS,
		});
		return '';
	}

	const parsedImage = parseV1ProfileImageUri(profileResult.profile.image, canonicalPubky);
	if (!parsedImage) {
		await clearAvatarStateAndCache({ canonicalPubky, dispatch, external });
		refreshStates.set(canonicalPubky, {
			checkedAt: now,
			ttlMs: AVATAR_REFRESH_TTL_MS,
		});
		return '';
	}

	// Content-addressed v1 hash: if this exact file is already cached on disk, skip re-downloading.
	const existingPath = await findCachedAvatarFileForHash(canonicalPubky, parsedImage.hash);
	if (!isEpochCurrent(canonicalPubky, capturedGlobalEpoch, capturedPubkyEpoch)) {
		return '';
	}
	if (existingPath) {
		const cachedUri = filePathToUri(existingPath);
		applyAvatarUri({ canonicalPubky, uri: cachedUri, dispatch, external });
		refreshStates.set(canonicalPubky, {
			checkedAt: now,
			ttlMs: AVATAR_REFRESH_TTL_MS,
		});
		return cachedUri;
	}

	const previousState = refreshStates.get(canonicalPubky);
	if (
		!force &&
		previousState?.failedImageUri === parsedImage.uri &&
		now - previousState.checkedAt < previousState.ttlMs
	) {
		return '';
	}

	const downloadResult = await downloadV1AvatarImage(parsedImage.uri);
	if (!isEpochCurrent(canonicalPubky, capturedGlobalEpoch, capturedPubkyEpoch)) {
		return '';
	}

	if (downloadResult.status === 'transient_error') {
		refreshStates.set(canonicalPubky, {
			checkedAt: Date.now(),
			ttlMs: AVATAR_TRANSIENT_FAILURE_TTL_MS,
		});
		return '';
	}

	if (downloadResult.status === 'permanent_error') {
		await clearAvatarStateAndCache({ canonicalPubky, dispatch, external });
		refreshStates.set(canonicalPubky, {
			checkedAt: Date.now(),
			ttlMs: AVATAR_REFRESH_TTL_MS,
			failedImageUri: parsedImage.uri,
		});
		return '';
	}

	const thumbnail = createAvatarThumbnail(downloadResult.bytes, downloadResult.detected);
	if (!thumbnail) {
		await clearAvatarStateAndCache({ canonicalPubky, dispatch, external });
		refreshStates.set(canonicalPubky, {
			checkedAt: Date.now(),
			ttlMs: AVATAR_REFRESH_TTL_MS,
			failedImageUri: parsedImage.uri,
		});
		return '';
	}

	try {
		if (!isEpochCurrent(canonicalPubky, capturedGlobalEpoch, capturedPubkyEpoch)) {
			return '';
		}
		if (!external) {
			const currentPubkys = getStorePubkysSafely();
			if (!findStoreKeyForPubky(currentPubkys, canonicalPubky)) {
				return '';
			}
		}

		const cachedUri = await writeAvatarThumbnailToDisk({
			canonicalPubky,
			hash: parsedImage.hash,
			thumbnail,
		});
		if (!isEpochCurrent(canonicalPubky, capturedGlobalEpoch, capturedPubkyEpoch)) {
			await removeCachedFilesForPubky(canonicalPubky);
			return '';
		}
		applyAvatarUri({ canonicalPubky, uri: cachedUri, dispatch, external });
		refreshStates.set(canonicalPubky, {
			checkedAt: Date.now(),
			ttlMs: AVATAR_REFRESH_TTL_MS,
		});
		return cachedUri;
	} catch {
		refreshStates.set(canonicalPubky, {
			checkedAt: Date.now(),
			ttlMs: AVATAR_TRANSIENT_FAILURE_TTL_MS,
		});
		return '';
	}
};

/**
 * Applies an already-fetched v1 profile (for instance from `importPubky`) to avoid a duplicate
 * profile fetch when both name and avatar are needed together.
 */
export const syncProfileAvatarFromProfile = ({
	pubky,
	profile,
	dispatch,
}: {
	pubky: string;
	profile: TProfile;
	dispatch: Dispatch;
}): Promise<string> => {
	const canonicalPubky = normalizeAvatarPubky(pubky);
	if (!canonicalPubky || !isOnlineNow()) {
		return Promise.resolve('');
	}

	const capturedGlobalEpoch = globalCacheEpoch;
	const capturedPubkyEpoch = pubkyCacheEpochs.get(canonicalPubky) ?? 0;

	const run = applyFetchedProfileAvatar({
		canonicalPubky,
		profileResult: { status: 'ok', profile },
		dispatch,
		external: false,
		force: true,
		capturedGlobalEpoch,
		capturedPubkyEpoch,
	}).finally(() => {
		if (inFlightRefreshes.get(canonicalPubky) === run) {
			inFlightRefreshes.delete(canonicalPubky);
		}
	});

	inFlightRefreshes.set(canonicalPubky, run);
	return run;
};

/**
 * Fetches and caches the social-specs v1 profile picture for a signed-up or external pubky.
 * Makes no network requests for non-signed-up stored pubkys or while offline.
 */
export const refreshProfileAvatar = ({
	pubky,
	dispatch,
	force = false,
	external = false,
}: {
	pubky: string;
	dispatch?: Dispatch;
	force?: boolean;
	external?: boolean;
}): Promise<string> => {
	const canonicalPubky = normalizeAvatarPubky(pubky);
	if (!canonicalPubky || !isOnlineNow()) {
		return Promise.resolve('');
	}

	if (!external) {
		const pubkys = getStorePubkysSafely();
		const storeKey = findStoreKeyForPubky(pubkys, canonicalPubky);
		const stored = storeKey ? pubkys[storeKey] : undefined;
		if (!stored?.signedUp) {
			return Promise.resolve('');
		}
	}

	const existing = inFlightRefreshes.get(canonicalPubky);
	if (existing && !force) {
		return existing;
	}

	const state = refreshStates.get(canonicalPubky);
	if (!force && state && Date.now() - state.checkedAt < state.ttlMs) {
		return Promise.resolve('');
	}

	const capturedGlobalEpoch = globalCacheEpoch;
	const capturedPubkyEpoch = pubkyCacheEpochs.get(canonicalPubky) ?? 0;

	const run = (async (): Promise<string> => {
		if (existing) {
			try {
				await existing;
			} catch {
				// Proceed with the forced refresh after a previous in-flight error.
			}
		}
		if (!isEpochCurrent(canonicalPubky, capturedGlobalEpoch, capturedPubkyEpoch)) {
			return '';
		}
		const profileResult = await fetchV1Profile(canonicalPubky);
		return applyFetchedProfileAvatar({
			canonicalPubky,
			profileResult,
			dispatch,
			external,
			force,
			capturedGlobalEpoch,
			capturedPubkyEpoch,
		});
	})().finally(() => {
		if (inFlightRefreshes.get(canonicalPubky) === run) {
			inFlightRefreshes.delete(canonicalPubky);
		}
	});

	inFlightRefreshes.set(canonicalPubky, run);
	return run;
};

/**
 * Handles `<Image onError>` when a cached file on disk was purged or corrupted:
 * immediately clears the broken URI so Facehash renders, removes the bad file, and triggers
 * at most one background re-fetch for that URI.
 */
export const invalidateCachedProfileAvatar = async ({
	pubky,
	failedUri,
	dispatch,
	external = false,
}: {
	pubky: string;
	failedUri: string;
	dispatch?: Dispatch;
	external?: boolean;
}): Promise<void> => {
	const canonicalPubky = normalizeAvatarPubky(pubky);
	if (!canonicalPubky || !failedUri) {
		return;
	}

	const path = fileUriToPath(failedUri);
	if (path && path.startsWith(getAvatarCacheDir())) {
		await RNFS.unlink(path).catch(() => undefined);
	}

	if (external && externalAvatarUris.get(canonicalPubky) === failedUri) {
		setExternalAvatarUri(canonicalPubky, '');
	}

	if (dispatch) {
		const pubkys = getStorePubkysSafely();
		const storeKey = findStoreKeyForPubky(pubkys, canonicalPubky);
		if (storeKey && pubkys[storeKey]?.image === failedUri) {
			dispatch(setImage({ pubky: storeKey, image: '' }));
		}
	}

	if (recoveredBrokenUris.has(failedUri)) {
		return;
	}
	recoveredBrokenUris.add(failedUri);
	refreshStates.delete(canonicalPubky);
	await refreshProfileAvatar({ pubky: canonicalPubky, dispatch, force: true, external });
};

/**
 * Reads a cached local avatar file and returns a compact base64 thumbnail suitable for
 * the iOS credential provider extension's App Group snapshot.
 */
export const readAvatarThumbnailForSnapshot = async (
	fileUri: string | undefined,
): Promise<string | undefined> => {
	const path = fileUri ? fileUriToPath(fileUri) : null;
	if (!path) {
		return undefined;
	}

	try {
		if (!(await RNFS.exists(path))) {
			return undefined;
		}
		const base64 = await RNFS.readFile(path, 'base64');
		const bytes = decodeBase64Bounded(base64, MAX_AVATAR_BYTES);
		if (!bytes) {
			return undefined;
		}
		const detected = detectRasterImageType(bytes);
		if (!detected) {
			return undefined;
		}
		if (bytes.length <= MAX_SNAPSHOT_AVATAR_BYTES) {
			return base64.trim();
		}

		const smallThumb = createAvatarThumbnail(bytes, detected, SNAPSHOT_AVATAR_MAX_PX, {
			forceJpeg: true,
			jpegQuality: SNAPSHOT_JPEG_QUALITY,
		});
		if (!smallThumb || smallThumb.bytes.length > MAX_SNAPSHOT_AVATAR_BYTES) {
			return undefined;
		}
		return Buffer.from(smallThumb.bytes).toString('base64');
	} catch {
		return undefined;
	}
};

export const clearCachedProfileAvatar = async (pubky: string): Promise<void> => {
	const canonicalPubky = normalizeAvatarPubky(pubky);
	if (!canonicalPubky) {
		return;
	}
	bumpPubkyEpoch(canonicalPubky);
	refreshStates.delete(canonicalPubky);
	inFlightRefreshes.delete(canonicalPubky);
	setExternalAvatarUri(canonicalPubky, '');
	await removeCachedFilesForPubky(canonicalPubky);
};

export const clearAllCachedProfileAvatars = async (): Promise<void> => {
	globalCacheEpoch += 1;
	pubkyCacheEpochs.clear();
	refreshStates.clear();
	inFlightRefreshes.clear();
	recoveredBrokenUris.clear();
	if (externalAvatarUris.size > 0) {
		externalAvatarUris.clear();
		notifyExternalAvatarListeners();
	}
	const dir = getAvatarCacheDir();
	try {
		if (await RNFS.exists(dir)) {
			await RNFS.unlink(dir);
		}
	} catch {
		// Best-effort cache wipe.
	}
};

/** Test-only helper to clear in-memory refresh timers and caches between unit tests. */
export const resetProfileAvatarMemoryCacheForTests = (): void => {
	globalCacheEpoch += 1;
	pubkyCacheEpochs.clear();
	refreshStates.clear();
	inFlightRefreshes.clear();
	recoveredBrokenUris.clear();
	externalAvatarUris.clear();
	externalAvatarListeners.clear();
};
