import { err, ok } from '@synonymdev/result';
import * as RNFS from '@dr.pogodin/react-native-fs';
import { ImageFormat, Skia } from '@shopify/react-native-skia';
import { publicGetBytes, publicStats } from '@synonymdev/react-native-pubky';
import { Buffer } from 'buffer';
import { defaultPubkyState } from '../src/store/shapes/pubky';
import type { TPubkys } from '../src/types/pubky';

jest.mock('immer', () => jest.requireActual('../node_modules/immer/dist/cjs/index.js'));

let mockStorePubkys: TPubkys = {};
let mockIsOnline = true;

jest.mock('../src/utils/store-helpers.ts', () => ({
	getAllPubkysFromStore: jest.fn(() => mockStorePubkys),
	getIsOnline: jest.fn(() => mockIsOnline),
}));

import {
	AVATAR_REFRESH_TTL_MS,
	AVATAR_TRANSIENT_FAILURE_TTL_MS,
	MAX_AVATAR_BYTES,
	MAX_PROFILE_BYTES,
	MAX_SNAPSHOT_AVATAR_BYTES,
	clearAllCachedProfileAvatars,
	clearCachedProfileAvatar,
	createAvatarThumbnail,
	detectRasterImageType,
	fetchV1Profile,
	getAvatarCacheDir,
	getExternalAvatarUri,
	invalidateCachedProfileAvatar,
	parseV1ProfileImageUri,
	readAvatarThumbnailForSnapshot,
	refreshProfileAvatar,
	resetProfileAvatarMemoryCacheForTests,
	subscribeExternalAvatars,
	syncProfileAvatarFromProfile,
} from '../src/utils/profileAvatar';

const OWNER = 'o1gg96ewuojmopcjbz8895478wdtxtzzuxnfjjz8o8e77csa1ngo';
const OTHER = '8um71us3fyw6h8wbcxb5ar3rwusy1a6u49956ikzojg3gcwd1dty';
const HASH_A = 'YNYX9PB7DV1H21M7D63XQVCKN4';
const HASH_B = 'PZBQ010FF079VVZPQG1RNFN6DR';
const PROFILE_URL = `pubky://${OWNER}/pub/social/v1/profile.json`;
const IMAGE_URL_A = `pubky://${OWNER}/pub/social/v1/files/${HASH_A}.jpg`;
const IMAGE_URL_B = `pubky://${OWNER}/pub/social/v1/files/${HASH_B}.png`;

const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const GIF89_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00]);
const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x50, 0x56]);

const encodeJson = (value: unknown): string => Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
const encodeBytes = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64');

let virtualFiles = new Map<string, string>();
let virtualDirs = new Set<string>();

const setupVirtualFs = (): void => {
	virtualFiles = new Map<string, string>();
	virtualDirs = new Set<string>();

	jest.mocked(RNFS.exists).mockImplementation(async filepath => {
		return virtualFiles.has(filepath) || virtualDirs.has(filepath);
	});
	jest.mocked(RNFS.mkdir).mockImplementation(async dirpath => {
		virtualDirs.add(dirpath);
	});
	jest.mocked(RNFS.writeFile).mockImplementation(async (filepath, content) => {
		virtualFiles.set(filepath, content);
	});
	jest.mocked(RNFS.moveFile).mockImplementation(async (from, to) => {
		const content = virtualFiles.get(from);
		if (content === undefined) {
			throw new Error(`ENOENT: ${from}`);
		}
		virtualFiles.delete(from);
		virtualFiles.set(to, content);
	});
	jest.mocked(RNFS.readFile).mockImplementation(async filepath => {
		const content = virtualFiles.get(filepath);
		if (content === undefined) {
			throw new Error(`ENOENT: ${filepath}`);
		}
		return content;
	});
	jest.mocked(RNFS.readDir).mockImplementation(async dirpath => {
		const prefix = `${dirpath}/`;
		const entries = [];
		for (const path of virtualFiles.keys()) {
			if (path.startsWith(prefix)) {
				const name = path.slice(prefix.length);
				if (!name.includes('/')) {
					entries.push({
						name,
						path,
						size: 0,
						isFile: () => true,
						isDirectory: () => false,
					});
				}
			}
		}
		return entries as never;
	});
	jest.mocked(RNFS.unlink).mockImplementation(async filepath => {
		virtualFiles.delete(filepath);
		if (virtualDirs.has(filepath)) {
			virtualDirs.delete(filepath);
			const prefix = `${filepath}/`;
			for (const path of [...virtualFiles.keys()]) {
				if (path.startsWith(prefix)) {
					virtualFiles.delete(path);
				}
			}
		}
	});
};

const setupSkiaMock = ({
	width = 600,
	height = 400,
	encodedBytes = JPEG_BYTES,
	decodeSucceeds = true,
}: {
	width?: number;
	height?: number;
	encodedBytes?: Uint8Array;
	decodeSucceeds?: boolean;
} = {}) => {
	const disposeData = jest.fn();
	const disposeImage = jest.fn();
	const disposeSurface = jest.fn();
	const disposeSnapshot = jest.fn();
	const drawImageRectOptions = jest.fn();
	const encodeToBytes = jest.fn(() => encodedBytes);

	jest.mocked(Skia.Data.fromBytes).mockImplementation(bytes => ({ bytes, dispose: disposeData }) as never);
	jest.mocked(Skia.Image.MakeImageFromEncoded).mockImplementation(() =>
		decodeSucceeds
			? ({
					width: () => width,
					height: () => height,
					dispose: disposeImage,
				} as never)
			: null,
	);
	jest.mocked(Skia.Surface.Make).mockImplementation(
		() =>
			({
				getCanvas: () => ({ drawImageRectOptions }),
				flush: jest.fn(),
				makeImageSnapshot: () => ({
					encodeToBytes,
					dispose: disposeSnapshot,
				}),
				dispose: disposeSurface,
			}) as never,
	);

	return {
		disposeData,
		disposeImage,
		disposeSurface,
		disposeSnapshot,
		drawImageRectOptions,
		encodeToBytes,
	};
};

beforeEach(() => {
	jest.clearAllMocks();
	resetProfileAvatarMemoryCacheForTests();
	mockIsOnline = true;
	mockStorePubkys = {
		[OWNER]: { ...defaultPubkyState, signedUp: true, name: 'Alice' },
	};
	setupVirtualFs();
	setupSkiaMock();
});

afterEach(() => {
	jest.restoreAllMocks();
});

describe('parseV1ProfileImageUri', () => {
	it('accepts canonical social-specs v1 image URIs owned by the pubky', () => {
		expect(parseV1ProfileImageUri(IMAGE_URL_A, OWNER)).toEqual({
			uri: IMAGE_URL_A,
			owner: OWNER,
			hash: HASH_A,
			ext: 'jpg',
		});
		expect(parseV1ProfileImageUri(IMAGE_URL_B, `pk:${OWNER}`)).toEqual({
			uri: IMAGE_URL_B,
			owner: OWNER,
			hash: HASH_B,
			ext: 'png',
		});
		expect(parseV1ProfileImageUri(`pubky://${OWNER}/pub/social/v1/files/${HASH_A}.bin`, OWNER)?.ext).toBe(
			'bin',
		);
	});

	it('rejects cross-user URIs, v0 paths, /priv/ paths, web URLs, SVGs, and malformed paths', () => {
		const rejected = [
			`pubky://${OTHER}/pub/social/v1/files/${HASH_A}.jpg`,
			`pubky://${OWNER}/pub/pubky.app/files/${HASH_A}`,
			`pubky://${OWNER}/pub/pubky.app/blobs/${HASH_A}`,
			`pubky://${OWNER}/priv/social/v1/files/${HASH_A}.jpg`,
			`https://example.com/${HASH_A}.jpg`,
			`http://example.com/${HASH_A}.jpg`,
			`data:image/png;base64,${encodeBytes(PNG_BYTES)}`,
			`pubky://${OWNER}/pub/social/v1/files/${HASH_A}.svg`,
			`pubky://${OWNER}/pub/social/v1/files/${HASH_A}.PNG`,
			`pubky://${OWNER}/pub/social/v1/files/${HASH_A.toLowerCase()}.jpg`,
			`pubky://${OWNER}/pub/social/v1/files/YNYX9PB7DV1H21M7D63XQVCKN1.jpg`, // invalid final base32 symbol
			`pubky://${OWNER}/pub/social/v1/files/../files/${HASH_A}.jpg`,
			`pubky://${OWNER}/pub/social/v1/files/${HASH_A}.jpg?v=1`,
			`pubky://${OWNER}/pub/social/v1/files/${HASH_A}.jpg#frag`,
			`pubky://${OWNER}/pub/social/v1/files/${HASH_A}%2ejpg`,
			` pubky://${OWNER}/pub/social/v1/files/${HASH_A}.jpg`,
			'',
			null,
			42,
		];

		for (const candidate of rejected) {
			expect(parseV1ProfileImageUri(candidate, OWNER)).toBeNull();
		}
	});
});

describe('detectRasterImageType', () => {
	it('identifies JPEG, PNG, GIF, and WebP from magic bytes', () => {
		expect(detectRasterImageType(JPEG_BYTES)).toEqual({ mimeType: 'image/jpeg', ext: 'jpg' });
		expect(detectRasterImageType(PNG_BYTES)).toEqual({ mimeType: 'image/png', ext: 'png' });
		expect(detectRasterImageType(GIF89_BYTES)).toEqual({ mimeType: 'image/gif', ext: 'gif' });
		expect(detectRasterImageType(WEBP_BYTES)).toEqual({ mimeType: 'image/webp', ext: 'webp' });
	});

	it('rejects SVG, HTML, JSON, empty, and unknown payloads', () => {
		expect(detectRasterImageType(new Uint8Array(Buffer.from('<svg></svg>', 'utf8')))).toBeNull();
		expect(detectRasterImageType(new Uint8Array(Buffer.from('<!DOCTYPE html>', 'utf8')))).toBeNull();
		expect(detectRasterImageType(new Uint8Array(Buffer.from('{"src":"x"}', 'utf8')))).toBeNull();
		expect(detectRasterImageType(new Uint8Array([]))).toBeNull();
		expect(detectRasterImageType(new Uint8Array([0x00, 0x01, 0x02, 0x03]))).toBeNull();
	});
});

describe('fetchV1Profile', () => {
	it('reads only /pub/social/v1/profile.json and parses valid profile JSON', async () => {
		const encoded = encodeJson({ name: 'Alice', bio: 'Hello', image: IMAGE_URL_A });
		jest.mocked(publicStats).mockResolvedValueOnce(ok({ contentLength: '80' }));
		jest.mocked(publicGetBytes).mockResolvedValueOnce(ok(encoded));

		const result = await fetchV1Profile(OWNER);
		expect(publicStats).toHaveBeenCalledWith(PROFILE_URL);
		expect(publicGetBytes).toHaveBeenCalledWith(PROFILE_URL);
		expect(result).toEqual({
			status: 'ok',
			profile: {
				name: 'Alice',
				bio: 'Hello',
				image: IMAGE_URL_A,
				links: [],
			},
		});
	});

	it('returns missing when publicStats returns null (404)', async () => {
		jest.mocked(publicStats).mockResolvedValueOnce(ok(null));
		expect(await fetchV1Profile(OWNER)).toEqual({ status: 'missing' });
		expect(publicGetBytes).not.toHaveBeenCalled();
	});

	it('rejects oversized profiles before downloading bytes', async () => {
		jest.mocked(publicStats).mockResolvedValueOnce(ok({ contentLength: String(MAX_PROFILE_BYTES + 1) }));
		expect(await fetchV1Profile(OWNER)).toEqual({ status: 'invalid' });
		expect(publicGetBytes).not.toHaveBeenCalled();
	});

	it('returns transient_error on transport failures', async () => {
		jest
			.mocked(publicStats)
			.mockResolvedValueOnce(err({ kind: 'transport', message: 'timeout', retryable: true } as never));
		expect(await fetchV1Profile(OWNER)).toEqual({ status: 'transient_error', message: 'timeout' });
	});
});

describe('createAvatarThumbnail', () => {
	it('centre-crops, downscales to at most 256px, chooses JPEG/PNG format, and disposes Skia objects', () => {
		const skia = setupSkiaMock({ width: 800, height: 400, encodedBytes: JPEG_BYTES });
		const thumb = createAvatarThumbnail(JPEG_BYTES, { mimeType: 'image/jpeg', ext: 'jpg' });

		expect(thumb).toEqual({ bytes: JPEG_BYTES, ext: 'jpg' });
		expect(Skia.Surface.Make).toHaveBeenCalledWith(256, 256);
		expect(Skia.XYWHRect).toHaveBeenCalledWith(200, 0, 400, 400);
		expect(Skia.XYWHRect).toHaveBeenCalledWith(0, 0, 256, 256);
		expect(skia.encodeToBytes).toHaveBeenCalledWith(ImageFormat.JPEG, 85);
		expect(skia.disposeSnapshot).toHaveBeenCalled();
		expect(skia.disposeSurface).toHaveBeenCalled();
		expect(skia.disposeImage).toHaveBeenCalled();
		expect(skia.disposeData).toHaveBeenCalled();

		const pngSkia = setupSkiaMock({ width: 120, height: 120, encodedBytes: PNG_BYTES });
		const pngThumb = createAvatarThumbnail(PNG_BYTES, { mimeType: 'image/png', ext: 'png' });
		expect(pngThumb).toEqual({ bytes: PNG_BYTES, ext: 'png' });
		expect(Skia.Surface.Make).toHaveBeenCalledWith(120, 120);
		expect(pngSkia.encodeToBytes).toHaveBeenCalledWith(ImageFormat.PNG, 100);
	});

	it('returns null and disposes data when Skia cannot decode the image', () => {
		const skia = setupSkiaMock({ decodeSucceeds: false });
		expect(createAvatarThumbnail(JPEG_BYTES, { mimeType: 'image/jpeg', ext: 'jpg' })).toBeNull();
		expect(skia.disposeData).toHaveBeenCalled();
	});
});

describe('refreshProfileAvatar', () => {
	it('makes zero network calls for stored pubkys that are not signed up', async () => {
		mockStorePubkys[OWNER] = { ...defaultPubkyState, signedUp: false };
		const dispatch = jest.fn();

		await refreshProfileAvatar({ pubky: OWNER, dispatch });

		expect(publicStats).not.toHaveBeenCalled();
		expect(publicGetBytes).not.toHaveBeenCalled();
		expect(dispatch).not.toHaveBeenCalled();
	});

	it('makes zero network calls while offline', async () => {
		mockIsOnline = false;
		const dispatch = jest.fn();

		await refreshProfileAvatar({ pubky: OWNER, dispatch });

		expect(publicStats).not.toHaveBeenCalled();
		expect(publicGetBytes).not.toHaveBeenCalled();
	});

	it('downloads, resizes, caches to disk, stores file:// URI in Redux, and skips re-download when hash is unchanged', async () => {
		const dispatch = jest.fn();
		const profileBase64 = encodeJson({ name: 'Alice', image: IMAGE_URL_A });

		jest
			.mocked(publicStats)
			.mockResolvedValueOnce(ok({ contentLength: '100' }))
			.mockResolvedValueOnce(ok({ contentLength: String(JPEG_BYTES.length) }));
		jest
			.mocked(publicGetBytes)
			.mockResolvedValueOnce(ok(profileBase64))
			.mockResolvedValueOnce(ok(encodeBytes(JPEG_BYTES)));

		const uri = await refreshProfileAvatar({ pubky: OWNER, dispatch });
		const expectedPath = `${getAvatarCacheDir()}/${OWNER}-${HASH_A}.jpg`;
		const expectedUri = `file://${expectedPath}`;

		expect(uri).toBe(expectedUri);
		expect(virtualFiles.has(expectedPath)).toBe(true);
		expect(dispatch).toHaveBeenCalledWith({
			type: 'pubky/setImage',
			payload: { pubky: OWNER, image: expectedUri },
		});
		// Ensure base64 is never persisted into Redux.
		expect(expectedUri.startsWith('file://')).toBe(true);

		// A non-forced call within the 6-hour TTL performs zero network calls.
		jest.clearAllMocks();
		await refreshProfileAvatar({ pubky: OWNER, dispatch });
		expect(publicStats).not.toHaveBeenCalled();

		// A forced refresh checks profile.json, sees the same hash on disk, and skips re-downloading the image.
		mockStorePubkys[OWNER].image = expectedUri;
		jest.mocked(publicStats).mockResolvedValueOnce(ok({ contentLength: '100' }));
		jest.mocked(publicGetBytes).mockResolvedValueOnce(ok(profileBase64));

		const refreshedUri = await refreshProfileAvatar({ pubky: OWNER, dispatch, force: true });
		expect(refreshedUri).toBe(expectedUri);
		expect(publicStats).toHaveBeenCalledTimes(1);
		expect(publicStats).toHaveBeenCalledWith(PROFILE_URL);
		expect(publicGetBytes).toHaveBeenCalledTimes(1);
		expect(publicGetBytes).toHaveBeenCalledWith(PROFILE_URL);
	});

	it('replaces old cached files when profile.image updates to a new hash and reverts to Facehash on removal', async () => {
		const dispatch = jest.fn();
		const oldPath = `${getAvatarCacheDir()}/${OWNER}-${HASH_A}.jpg`;
		virtualDirs.add(getAvatarCacheDir());
		virtualFiles.set(oldPath, encodeBytes(JPEG_BYTES));
		mockStorePubkys[OWNER].image = `file://${oldPath}`;

		setupSkiaMock({ encodedBytes: PNG_BYTES });
		jest
			.mocked(publicStats)
			.mockResolvedValueOnce(ok({ contentLength: '100' }))
			.mockResolvedValueOnce(ok({ contentLength: String(PNG_BYTES.length) }));
		jest
			.mocked(publicGetBytes)
			.mockResolvedValueOnce(ok(encodeJson({ name: 'Alice', image: IMAGE_URL_B })))
			.mockResolvedValueOnce(ok(encodeBytes(PNG_BYTES)));

		const newUri = await refreshProfileAvatar({ pubky: OWNER, dispatch, force: true });
		const newPath = `${getAvatarCacheDir()}/${OWNER}-${HASH_B}.png`;

		expect(newUri).toBe(`file://${newPath}`);
		expect(virtualFiles.has(newPath)).toBe(true);
		expect(virtualFiles.has(oldPath)).toBe(false);
		expect(dispatch).toHaveBeenCalledWith({
			type: 'pubky/setImage',
			payload: { pubky: OWNER, image: `file://${newPath}` },
		});

		// Now the user removes their avatar in their profile.
		mockStorePubkys[OWNER].image = `file://${newPath}`;
		jest.clearAllMocks();
		jest.mocked(publicStats).mockResolvedValueOnce(ok({ contentLength: '40' }));
		jest.mocked(publicGetBytes).mockResolvedValueOnce(ok(encodeJson({ name: 'Alice', image: null })));

		await refreshProfileAvatar({ pubky: OWNER, dispatch, force: true });
		expect(virtualFiles.has(newPath)).toBe(false);
		expect(dispatch).toHaveBeenCalledWith({
			type: 'pubky/setImage',
			payload: { pubky: OWNER, image: '' },
		});
	});

	it('rejects images larger than 5 MiB via publicStats before downloading bytes', async () => {
		const dispatch = jest.fn();
		jest
			.mocked(publicStats)
			.mockResolvedValueOnce(ok({ contentLength: '100' }))
			.mockResolvedValueOnce(ok({ contentLength: String(MAX_AVATAR_BYTES + 1) }));
		jest.mocked(publicGetBytes).mockResolvedValueOnce(ok(encodeJson({ name: 'Alice', image: IMAGE_URL_A })));

		const uri = await refreshProfileAvatar({ pubky: OWNER, dispatch });
		expect(uri).toBe('');
		expect(publicGetBytes).toHaveBeenCalledTimes(1);
		expect(publicGetBytes).toHaveBeenCalledWith(PROFILE_URL);
	});

	it('rejects cross-user image URIs without fetching the other pubky', async () => {
		const dispatch = jest.fn();
		const foreignUri = `pubky://${OTHER}/pub/social/v1/files/${HASH_A}.jpg`;
		jest.mocked(publicStats).mockResolvedValueOnce(ok({ contentLength: '100' }));
		jest.mocked(publicGetBytes).mockResolvedValueOnce(ok(encodeJson({ name: 'Alice', image: foreignUri })));

		const uri = await refreshProfileAvatar({ pubky: OWNER, dispatch });
		expect(uri).toBe('');
		expect(publicStats).toHaveBeenCalledTimes(1);
		expect(publicStats).not.toHaveBeenCalledWith(foreignUri);
	});

	it('rejects non-image payloads (such as SVG disguised as .png) and caches permanent failure', async () => {
		const dispatch = jest.fn();
		const svgBase64 = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf8').toString(
			'base64',
		);

		jest
			.mocked(publicStats)
			.mockResolvedValueOnce(ok({ contentLength: '100' }))
			.mockResolvedValueOnce(ok({ contentLength: '50' }));
		jest
			.mocked(publicGetBytes)
			.mockResolvedValueOnce(ok(encodeJson({ name: 'Alice', image: IMAGE_URL_B })))
			.mockResolvedValueOnce(ok(svgBase64));

		expect(await refreshProfileAvatar({ pubky: OWNER, dispatch })).toBe('');
		expect(virtualFiles.size).toBe(0);

		// Within the 6-hour TTL, non-forced refresh does not hammer the homeserver again.
		jest.clearAllMocks();
		await refreshProfileAvatar({ pubky: OWNER, dispatch });
		expect(publicStats).not.toHaveBeenCalled();
	});

	it('keeps any existing cached avatar on transient errors and applies a 60s cooldown', async () => {
		const dispatch = jest.fn();
		const existingPath = `${getAvatarCacheDir()}/${OWNER}-${HASH_A}.jpg`;
		virtualDirs.add(getAvatarCacheDir());
		virtualFiles.set(existingPath, encodeBytes(JPEG_BYTES));
		mockStorePubkys[OWNER].image = `file://${existingPath}`;

		const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
		jest
			.mocked(publicStats)
			.mockResolvedValueOnce(err({ kind: 'transport', message: 'offline', retryable: true } as never));

		await refreshProfileAvatar({ pubky: OWNER, dispatch });
		expect(virtualFiles.has(existingPath)).toBe(true);
		expect(dispatch).not.toHaveBeenCalled();

		// Still inside 60s cooldown: no retry.
		jest.clearAllMocks();
		nowSpy.mockReturnValue(1_000_000 + AVATAR_TRANSIENT_FAILURE_TTL_MS - 1_000);
		await refreshProfileAvatar({ pubky: OWNER, dispatch });
		expect(publicStats).not.toHaveBeenCalled();

		// After 60s cooldown: retries automatically.
		nowSpy.mockReturnValue(1_000_000 + AVATAR_TRANSIENT_FAILURE_TTL_MS + 1);
		jest.mocked(publicStats).mockResolvedValueOnce(ok(null));
		await refreshProfileAvatar({ pubky: OWNER, dispatch });
		expect(publicStats).toHaveBeenCalledWith(PROFILE_URL);
	});

	it('deduplicates concurrent refreshes for the same pubky and respects the 6-hour TTL', async () => {
		const dispatch = jest.fn();
		const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(2_000_000);

		let resolveStats!: (value: ReturnType<typeof ok<null>>) => void;
		jest.mocked(publicStats).mockImplementationOnce(
			() =>
				new Promise(resolve => {
					resolveStats = resolve;
				}),
		);

		const first = refreshProfileAvatar({ pubky: OWNER, dispatch });
		const second = refreshProfileAvatar({ pubky: OWNER, dispatch });
		resolveStats(ok(null));
		await Promise.all([first, second]);
		expect(publicStats).toHaveBeenCalledTimes(1);

		// After 6 hours, non-forced refresh fetches again.
		nowSpy.mockReturnValue(2_000_000 + AVATAR_REFRESH_TTL_MS + 1);
		jest.mocked(publicStats).mockResolvedValueOnce(ok(null));
		await refreshProfileAvatar({ pubky: OWNER, dispatch });
		expect(publicStats).toHaveBeenCalledTimes(2);
	});

	it('caches and notifies subscribers for unadopted external Bitkit pubkys without mutating Redux', async () => {
		mockStorePubkys = {};
		const listener = jest.fn();
		const unsubscribe = subscribeExternalAvatars(listener);

		jest
			.mocked(publicStats)
			.mockResolvedValueOnce(ok({ contentLength: '100' }))
			.mockResolvedValueOnce(ok({ contentLength: String(JPEG_BYTES.length) }));
		jest
			.mocked(publicGetBytes)
			.mockResolvedValueOnce(ok(encodeJson({ name: 'Bitkit User', image: IMAGE_URL_A })))
			.mockResolvedValueOnce(ok(encodeBytes(JPEG_BYTES)));

		const uri = await refreshProfileAvatar({ pubky: OWNER, external: true });
		expect(uri).toBe(`file://${getAvatarCacheDir()}/${OWNER}-${HASH_A}.jpg`);
		expect(getExternalAvatarUri(OWNER)).toBe(uri);
		expect(listener).toHaveBeenCalledTimes(1);
		unsubscribe();
	});

	it('applies an already-fetched profile via syncProfileAvatarFromProfile without fetching profile.json again', async () => {
		const dispatch = jest.fn();
		jest.mocked(publicStats).mockResolvedValueOnce(ok({ contentLength: String(JPEG_BYTES.length) }));
		jest.mocked(publicGetBytes).mockResolvedValueOnce(ok(encodeBytes(JPEG_BYTES)));

		const uri = await syncProfileAvatarFromProfile({
			pubky: OWNER,
			profile: { name: 'Alice', bio: '', image: IMAGE_URL_A, links: [] },
			dispatch,
		});

		expect(publicStats).toHaveBeenCalledTimes(1);
		expect(publicStats).toHaveBeenCalledWith(IMAGE_URL_A);
		expect(uri).toBe(`file://${getAvatarCacheDir()}/${OWNER}-${HASH_A}.jpg`);
	});
});

describe('cache invalidation, cleanup, and iOS snapshot thumbnail reading', () => {
	it('invalidates a broken cached file and triggers at most one recovery re-fetch per URI', async () => {
		const dispatch = jest.fn();
		const brokenPath = `${getAvatarCacheDir()}/${OWNER}-${HASH_A}.jpg`;
		const brokenUri = `file://${brokenPath}`;
		virtualDirs.add(getAvatarCacheDir());
		virtualFiles.set(brokenPath, encodeBytes(JPEG_BYTES));
		mockStorePubkys[OWNER].image = brokenUri;

		jest.mocked(publicStats).mockResolvedValueOnce(ok(null));
		await invalidateCachedProfileAvatar({ pubky: OWNER, failedUri: brokenUri, dispatch });

		expect(virtualFiles.has(brokenPath)).toBe(false);
		expect(dispatch).toHaveBeenCalledWith({
			type: 'pubky/setImage',
			payload: { pubky: OWNER, image: '' },
		});
		expect(publicStats).toHaveBeenCalledTimes(1);

		// Repeating invalidation for the exact same broken URI does not loop network calls.
		jest.clearAllMocks();
		await invalidateCachedProfileAvatar({ pubky: OWNER, failedUri: brokenUri, dispatch });
		expect(publicStats).not.toHaveBeenCalled();
	});

	it('clears cached files for a single pubky and wipes the whole cache directory on reset', async () => {
		const pathA = `${getAvatarCacheDir()}/${OWNER}-${HASH_A}.jpg`;
		const pathB = `${getAvatarCacheDir()}/${OTHER}-${HASH_B}.png`;
		virtualDirs.add(getAvatarCacheDir());
		virtualFiles.set(pathA, encodeBytes(JPEG_BYTES));
		virtualFiles.set(pathB, encodeBytes(PNG_BYTES));

		await clearCachedProfileAvatar(OWNER);
		expect(virtualFiles.has(pathA)).toBe(false);
		expect(virtualFiles.has(pathB)).toBe(true);

		await clearAllCachedProfileAvatars();
		expect(virtualFiles.size).toBe(0);
	});

	it('returns base64 directly for compact thumbnails and downscales larger files for the iOS snapshot', async () => {
		const smallPath = `${getAvatarCacheDir()}/${OWNER}-${HASH_A}.jpg`;
		virtualDirs.add(getAvatarCacheDir());
		virtualFiles.set(smallPath, encodeBytes(JPEG_BYTES));

		expect(await readAvatarThumbnailForSnapshot(`file://${smallPath}`)).toBe(encodeBytes(JPEG_BYTES));

		// Large PNG > 32 KiB gets downscaled to 64x64 JPEG.
		const largePng = new Uint8Array(MAX_SNAPSHOT_AVATAR_BYTES + 1024);
		largePng.set(PNG_BYTES, 0);
		const largePath = `${getAvatarCacheDir()}/${OWNER}-${HASH_B}.png`;
		virtualFiles.set(largePath, encodeBytes(largePng));
		const skia = setupSkiaMock({ width: 256, height: 256, encodedBytes: JPEG_BYTES });

		expect(await readAvatarThumbnailForSnapshot(`file://${largePath}`)).toBe(encodeBytes(JPEG_BYTES));
		expect(Skia.Surface.Make).toHaveBeenCalledWith(64, 64);
		expect(skia.encodeToBytes).toHaveBeenCalledWith(ImageFormat.JPEG, 80);

		// Missing file returns undefined cleanly.
		expect(await readAvatarThumbnailForSnapshot('file:///does-not-exist.jpg')).toBeUndefined();
	});
});
