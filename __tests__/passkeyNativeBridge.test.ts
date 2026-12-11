import fs from 'fs';
import path from 'path';
import { Buffer } from 'buffer';
import vectors from './fixtures/passkey/vectors.json';

const REPO_ROOT = path.resolve(__dirname, '..');
const IOS_BRIDGE_PATH = path.join(REPO_ROOT, 'ios/pubkyring/PubkyPasskey.m');
const IOS_APP_ENTITLEMENTS_PATH = path.join(REPO_ROOT, 'ios/pubkyring/pubkyring.entitlements');
const IOS_EXT_ENTITLEMENTS_PATH = path.join(
	REPO_ROOT,
	'ios/PubkyRingCredentialProvider/PubkyRingCredentialProvider.entitlements',
);
const IOS_EXT_INFO_PLIST_PATH = path.join(REPO_ROOT, 'ios/PubkyRingCredentialProvider/Info.plist');
const IOS_MAILBOX_PATH = path.join(REPO_ROOT, 'ios/PubkyRingCredentialProvider/PasskeyMailbox.swift');
const IOS_PBXPROJ_PATH = path.join(REPO_ROOT, 'ios/pubkyring.xcodeproj/project.pbxproj');
const ANDROID_BRIDGE_PATH = path.join(
	REPO_ROOT,
	'android/app/src/main/java/com/pubkyring/passkey/PubkyPasskeyModule.kt',
);
const ANDROID_CONSENT_ACTIVITY_PATH = path.join(
	REPO_ROOT,
	'android/app/src/main/java/com/pubkyring/passkey/PasskeyConsentActivity.kt',
);

/**
 * Extracts exported React Native method names and JS parameter counts from Objective-C
 * `RCT_EXPORT_METHOD(...)` declarations (excluding trailing resolver/rejecter promise blocks).
 */
const parseObjcBridgeMethods = (source: string): Record<string, number> => {
	const methods: Record<string, number> = {};
	const regex = /RCT_EXPORT_METHOD\(\s*([A-Za-z_][A-Za-z0-9_]*)([\s\S]*?)\)\s*\{/g;
	let match: RegExpExecArray | null;
	while ((match = regex.exec(source)) !== null) {
		const name = match[1];
		const signature = match[2];
		const withoutPromise = signature
			.replace(/(?:\bresolver)?\s*:\s*\(\s*RCTPromiseResolveBlock\s*\)\s*[A-Za-z_][A-Za-z0-9_]*/g, '')
			.replace(/(?:\brejecter)?\s*:\s*\(\s*RCTPromiseRejectBlock\s*\)\s*[A-Za-z_][A-Za-z0-9_]*/g, '');
		const colonMatches = withoutPromise.match(/:/g);
		methods[name] = colonMatches ? colonMatches.length : 0;
	}
	return methods;
};

/**
 * Extracts exported React Native method names and JS parameter counts from Kotlin
 * `@ReactMethod fun name(...)` declarations (excluding the trailing `Promise` parameter).
 */
const parseKotlinBridgeMethods = (source: string): Record<string, number> => {
	const methods: Record<string, number> = {};
	const regex = /@ReactMethod\s+fun\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(([\s\S]*?)\)/g;
	let match: RegExpExecArray | null;
	while ((match = regex.exec(source)) !== null) {
		const name = match[1];
		const paramsRaw = match[2].trim();
		if (!paramsRaw) {
			methods[name] = 0;
			continue;
		}
		const params = paramsRaw
			.split(',')
			.map(p => p.trim())
			.filter(Boolean)
			.filter(p => !/:\s*Promise\b/.test(p));
		methods[name] = params.length;
	}
	return methods;
};

const loadNativeAndReport = ({
	os,
	version,
	nativeModule,
}: {
	os: 'ios' | 'android';
	version: number | string;
	nativeModule: Record<string, jest.Mock> | undefined;
}) => {
	jest.resetModules();
	jest.doMock('react-native', () => ({
		NativeModules: nativeModule ? { PubkyPasskey: nativeModule } : {},
		Platform: { OS: os, Version: version },
	}));
	const native = require('../src/passkey/native') as typeof import('../src/passkey/native');
	const report = require('../src/passkey/report') as typeof import('../src/passkey/report');
	return { native, report };
};

describe('PubkyPasskey native bridge contract (H028)', () => {
	afterEach(() => {
		jest.dontMock('react-native');
		jest.resetModules();
	});

	it('keeps iOS and Android exported bridge method names and JS arities in exact parity (with iOS-only requestEnableProvider)', () => {
		const iosSource = fs.readFileSync(IOS_BRIDGE_PATH, 'utf8');
		const androidSource = fs.readFileSync(ANDROID_BRIDGE_PATH, 'utf8');
		const iosMethods = parseObjcBridgeMethods(iosSource);
		const androidMethods = parseKotlinBridgeMethods(androidSource);

		const sharedContract: Record<string, number> = {
			writeSnapshot: 1,
			getProviderStatus: 0,
			openProviderSettings: 0,
			completeRequest: 3,
			cancelRequest: 3,
			sealRefusalReport: 4,
			sealPasskeyReadyHint: 2,
			postRelayBytes: 3,
			pruneIdentity: 1,
			clearPasskeyState: 0,
		};
		const iosContract: Record<string, number> = {
			...sharedContract,
			requestEnableProvider: 0,
		};

		expect(iosMethods).toEqual(iosContract);
		expect(androidMethods).toEqual(sharedContract);
		expect(iosSource).toContain('#import "pubkyring-Swift.h"');
		expect(iosSource).toContain('PubkyReportCryptoBridge');
		expect(iosSource).toContain('PubkyPasskeySettingsBridge');
		expect(iosSource).toContain('resyncStoredIdentitiesIfAvailable');
		expect(iosSource).toContain('resyncStoredIdentitiesIfNeededWithCompletion');
		expect(iosSource).toContain('UIApplicationDidBecomeActiveNotification');
		expect(iosSource).toContain('UIApplicationWillResignActiveNotification');
		expect(iosSource).toContain('willPerformHTTPRedirection');
		expect(iosSource).toContain('completionHandler(nil)');
		expect(iosSource).toContain('[NSNull null]');
		expect(androidSource).toContain('instanceFollowRedirects = false');

		const iosMailboxSource = fs.readFileSync(IOS_MAILBOX_PATH, 'utf8');
		expect(iosMailboxSource).not.toContain('allowRedirects: Bool = true');
		expect(iosMailboxSource).toContain('init(maxBytes: Int, requireStatus200: Bool, allowRedirects: Bool = false)');
		expect(iosMailboxSource).toMatch(/boundedData\([\s\S]*?maxBytes: maxBodyBytes, allowRedirects: false\)/);
		expect(iosMailboxSource).toMatch(/boundedData\([\s\S]*?maxBytes: maxDeleteBodyBytes, requireStatus200: false, allowRedirects: false\)/);
		// On iOS, refusal reports are sealed natively in the extension (PasskeyReport.swift);
		// the main-app bridge keeps the 4-arg method for H028 parity and fails closed.
		const iosSealReportMatch =
			/RCT_EXPORT_METHOD\(sealRefusalReport:[\s\S]*?\)\s*\{([\s\S]*?)\}/.exec(iosSource);
		expect(iosSealReportMatch?.[1].trim()).toBe('resolve([NSNull null]);');
	});

	it('wires PubkyReportCrypto.swift and PubkyPasskeySettings.swift into the pubkyring iOS app target in project.pbxproj', () => {
		const pbxproj = fs.readFileSync(IOS_PBXPROJ_PATH, 'utf8');
		expect(pbxproj).toContain('/* PubkyReportCrypto.swift in Sources */');
		expect(pbxproj).toContain('path = pubkyring/PubkyReportCrypto.swift;');
		expect(pbxproj).toContain('/* PubkyPasskeySettings.swift in Sources */');
		expect(pbxproj).toContain('path = pubkyring/PubkyPasskeySettings.swift;');

		// PubkyPasskeySettings.swift uses UIApplication.shared and must only compile in the app target.
		const extSourcesMatch =
			/63EB4FED45A91F6C94D6FB8D \/\* Sources \*\/ = \{[\s\S]*?files = \(([\s\S]*?)\);/.exec(pbxproj);
		expect(extSourcesMatch?.[1]).not.toContain('PubkyPasskeySettings.swift');
	});

	it('resolves Android PasskeyConsentActivity by requestId via a weak-reference registry with atomic finish and lifecycle cleanup', () => {
		const androidBridge = fs.readFileSync(ANDROID_BRIDGE_PATH, 'utf8');
		const androidConsentActivity = fs.readFileSync(ANDROID_CONSENT_ACTIVITY_PATH, 'utf8');

		expect(androidBridge).toContain('PasskeyConsentActivity.find(requestId)');
		expect(androidConsentActivity).toContain(
			'ConcurrentHashMap<String, WeakReference<PasskeyConsentActivity>>',
		);
		expect(androidConsentActivity).toContain('private val finished = AtomicBoolean(false)');
		expect(androidConsentActivity).toContain('pending?.requestId?.let { register(it, this) }');
		expect(androidConsentActivity).toMatch(
			/override fun onDestroy\(\)[\s\S]*?pending\?\.requestId\?\.let \{ unregister\(it, this\) \}/,
		);
		expect(androidConsentActivity).toMatch(
			/private fun finishWith\(result: Intent\): Boolean[\s\S]*?finished\.compareAndSet\(false, true\)[\s\S]*?unregister\(it, this\)[\s\S]*?runOnUiThread/,
		);
	});

	it('declares matching iOS autofill-credential-provider entitlements and extension Info.plist', () => {
		const appEntitlements = fs.readFileSync(IOS_APP_ENTITLEMENTS_PATH, 'utf8');
		const extEntitlements = fs.readFileSync(IOS_EXT_ENTITLEMENTS_PATH, 'utf8');
		const extInfoPlist = fs.readFileSync(IOS_EXT_INFO_PLIST_PATH, 'utf8');
		expect(appEntitlements).toContain(
			'com.apple.developer.authentication-services.autofill-credential-provider',
		);
		expect(extEntitlements).toContain(
			'com.apple.developer.authentication-services.autofill-credential-provider',
		);
		expect(extInfoPlist).toContain('com.apple.authentication-services-credential-provider-ui');
		expect(extInfoPlist).toContain('<key>ProvidesPasskeys</key>');
	});

	it('bundles PrivacyInfo.xcprivacy with declared required-reason APIs in the iOS Credential Provider extension target (H040)', () => {
		const manifestPath = path.join(REPO_ROOT, 'ios/PubkyRingCredentialProvider/PrivacyInfo.xcprivacy');
		const manifest = fs.readFileSync(manifestPath, 'utf8');
		expect(manifest).toContain('<key>NSPrivacyTracking</key>');
		expect(manifest).toContain('<false/>');
		expect(manifest).toContain('<key>NSPrivacyCollectedDataTypes</key>');
		expect(manifest).toContain('NSPrivacyAccessedAPICategoryUserDefaults');
		expect(manifest).toContain('<string>1C8F.1</string>');
		expect(manifest).toContain('<string>CA92.1</string>');
		expect(manifest).toContain('NSPrivacyAccessedAPICategoryFileTimestamp');
		expect(manifest).toContain('<string>C617.1</string>');
		expect(manifest).toContain('NSPrivacyAccessedAPICategorySystemBootTime');
		expect(manifest).toContain('<string>35F9.1</string>');

		const pbxproj = fs.readFileSync(IOS_PBXPROJ_PATH, 'utf8');
		expect(pbxproj).toContain(
			'B10A00010000000000000005 /* PrivacyInfo.xcprivacy in Resources */ = {isa = PBXBuildFile; fileRef = B10A00020000000000000005 /* PrivacyInfo.xcprivacy */; };',
		);
		expect(pbxproj).toContain(
			'B10A00020000000000000005 /* PrivacyInfo.xcprivacy */ = {isa = PBXFileReference; fileEncoding = 4; includeInIndex = 1; lastKnownFileType = text.plist.xml; path = PrivacyInfo.xcprivacy; sourceTree = "<group>"; };',
		);
		// Verify the extension's Resources build phase (50C779C7F0CD8C24218442E9) includes it.
		const extResourcesMatch =
			/50C779C7F0CD8C24218442E9 \/\* Resources \*\/ = \{[\s\S]*?files = \(([\s\S]*?)\);/.exec(pbxproj);
		expect(extResourcesMatch?.[1]).toContain(
			'B10A00010000000000000005 /* PrivacyInfo.xcprivacy in Resources */',
		);
	});

	it.each([
		{ os: 'ios' as const, version: '17.4' },
		{ os: 'android' as const, version: 34 },
	])(
		'calls cancelRequest and completeRequest with 3 arguments on $os',
		async ({ os, version }) => {
			const mockModule = {
				cancelRequest: jest.fn(async () => true),
				completeRequest: jest.fn(async () => true),
			};
			const { native } = loadNativeAndReport({ os, version, nativeModule: mockModule });

			expect(await native.cancelPasskeyRequest('req-1', 'Client ID mismatch', { refused: true })).toBe(true);
			expect(mockModule.cancelRequest).toHaveBeenCalledWith('req-1', 'Client ID mismatch', true);

			expect(await native.cancelPasskeyRequest('req-2', 'Cancelled')).toBe(true);
			expect(mockModule.cancelRequest).toHaveBeenCalledWith('req-2', 'Cancelled', false);

			expect(
				await native.completePasskeyRequest({
					requestId: 'req-3',
					pubky: 'o1gg',
					userVerified: true,
				}),
			).toBe(true);
			expect(mockModule.completeRequest).toHaveBeenCalledWith('req-3', 'o1gg', true);

			mockModule.completeRequest.mockRejectedValueOnce(new Error('signing failed'));
			expect(
				await native.completePasskeyRequest({
					requestId: 'req-4',
					pubky: 'o1gg',
					userVerified: true,
				}),
			).toBe(false);
		},
	);

	it('calls sealRefusalReport with 4 arguments on Android and returns sealed bytes', async () => {
		const sealedBytes = Buffer.from(vectors.report.bodyHex, 'hex');
		const sealedBase64 = sealedBytes.toString('base64');
		const mockModule = {
			sealRefusalReport: jest.fn(async () => sealedBase64),
		};
		const { native } = loadNativeAndReport({ os: 'android', version: 34, nativeModule: mockModule });

		const nonceB64Url = Buffer.from(vectors.report.nonceHex, 'hex').toString('base64url');
		const sealed = await native.sealPasskeyReport({
			epk: vectors.report.epk,
			nonce: nonceB64Url,
			rpId: vectors.report.rpId,
			reason: vectors.report.reason,
		});
		expect(mockModule.sealRefusalReport).toHaveBeenCalledWith(
			vectors.report.epk,
			nonceB64Url,
			vectors.report.rpId,
			vectors.report.reason,
		);
		expect(sealed).not.toBeNull();
		expect(Buffer.from(sealed!).toString('hex')).toBe(vectors.report.bodyHex);
	});

	it('fails closed on iOS without invoking the Android-only JS refusal report sealer', async () => {
		const fetchMock = jest.fn(async () => ({ ok: true }));
		const mockModule = {
			cancelRequest: jest.fn(async () => true),
			sealRefusalReport: jest.fn(async () => null),
		};
		const { native, report } = loadNativeAndReport({
			os: 'ios',
			version: '18.0',
			nativeModule: mockModule,
		});

		const nonceB64Url = Buffer.from(vectors.report.nonceHex, 'hex').toString('base64url');
		const sealed = await native.sealPasskeyReport({
			epk: vectors.report.epk,
			nonce: nonceB64Url,
			rpId: vectors.report.rpId,
			reason: vectors.report.reason,
		});
		expect(sealed).toBeNull();
		expect(mockModule.sealRefusalReport).not.toHaveBeenCalled();

		await report.refusePasskeyRequest({
			requestId: 'req-ios-fail-closed',
			envelope: vectors.envelope.base64url,
			rpId: vectors.report.rpId,
			reason: 'client_id_mismatch',
			fetchImpl: fetchMock as unknown as typeof fetch,
		});
		await new Promise(resolve => setImmediate(resolve));

		expect(mockModule.cancelRequest).toHaveBeenCalledWith('req-ios-fail-closed', 'client_id_mismatch', true);
		expect(mockModule.sealRefusalReport).not.toHaveBeenCalled();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it.each<{ label: string; impl: () => Promise<string | null> }>([
		{ label: 'returns null', impl: async () => null },
		{ label: 'returns empty string', impl: async () => '' },
		{
			label: 'rejects',
			impl: async () => {
				throw new Error('HPKE failure');
			},
		},
	])(
		'fails closed on Android and never sends a plaintext report when sealRefusalReport $label',
		async ({ impl }) => {
			const fetchMock = jest.fn(async () => ({ ok: true }));

			const mockModule = {
				cancelRequest: jest.fn(async () => true),
				sealRefusalReport: jest.fn(impl),
			};
			const { native, report } = loadNativeAndReport({
				os: 'android',
				version: 34,
				nativeModule: mockModule,
			});

			const nonceB64Url = Buffer.from(vectors.report.nonceHex, 'hex').toString('base64url');
			const sealed = await native.sealPasskeyReport({
				epk: vectors.report.epk,
				nonce: nonceB64Url,
				rpId: vectors.report.rpId,
				reason: vectors.report.reason,
			});
			expect(sealed).toBeNull();

			await report.refusePasskeyRequest({
				requestId: 'req-fail-closed',
				envelope: vectors.envelope.base64url,
				rpId: vectors.report.rpId,
				reason: 'client_id_mismatch',
				fetchImpl: fetchMock as unknown as typeof fetch,
			});
			await new Promise(resolve => setImmediate(resolve));

			expect(mockModule.cancelRequest).toHaveBeenCalledWith('req-fail-closed', 'client_id_mismatch', true);
			expect(fetchMock).not.toHaveBeenCalled();
		},
	);

	it('posts only encrypted HPKE bytes on Android refusal and cancels with refused=true', async () => {
		const sealedBytes = Buffer.from(vectors.report.bodyHex, 'hex');
		const fetchMock = jest.fn(async () => ({ ok: true }));

		const mockModule = {
			cancelRequest: jest.fn(async () => true),
			sealRefusalReport: jest.fn(async () => sealedBytes.toString('base64')),
		};
		const { report } = loadNativeAndReport({
			os: 'android',
			version: 34,
			nativeModule: mockModule,
		});

		await report.refusePasskeyRequest({
			requestId: 'req-ok',
			envelope: vectors.envelope.base64url,
			rpId: vectors.report.rpId,
			reason: 'client_id_mismatch',
			fetchImpl: fetchMock as unknown as typeof fetch,
		});
		await new Promise(resolve => setImmediate(resolve));

		expect(mockModule.cancelRequest).toHaveBeenCalledWith('req-ok', 'client_id_mismatch', true);
		expect(mockModule.sealRefusalReport).toHaveBeenCalledWith(
			'kN-sSW2BOQClhwV8qF4DVOq9xrQHJvhvF-zU_W-KbTQ',
			Buffer.from(vectors.envelope.input.nonce, 'hex').toString('base64url'),
			vectors.report.rpId,
			'client_id_mismatch',
		);
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe(vectors.report.url);
		expect(init.method).toBe('POST');
		expect(init.redirect).toBe('error');
		expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/octet-stream');
		expect(Buffer.from(init.body as Uint8Array).toString('hex')).toBe(vectors.report.bodyHex);
	});

	it('does not attempt sealing on unsupported OS versions', async () => {
		const mockModule = {
			cancelRequest: jest.fn(async () => true),
			sealRefusalReport: jest.fn(async () => 'AAAA'),
			sealPasskeyReadyHint: jest.fn(async () =>
				Buffer.from(vectors.readyHint.ready.bodyHex, 'hex').toString('base64'),
			),
		};
		const { native } = loadNativeAndReport({
			os: 'ios',
			version: '16.6',
			nativeModule: mockModule,
		});
		const sealed = await native.sealPasskeyReport({
			epk: vectors.report.epk,
			nonce: Buffer.from(vectors.report.nonceHex, 'hex').toString('base64url'),
			rpId: vectors.report.rpId,
			reason: vectors.report.reason,
		});
		expect(sealed).toBeNull();
		expect(mockModule.sealRefusalReport).not.toHaveBeenCalled();

		// iOS 17 lacks WebAuthn PRF, so passkey-ready hint sealing must stay disabled there too.
		const { native: ios17 } = loadNativeAndReport({
			os: 'ios',
			version: '17.4',
			nativeModule: mockModule,
		});
		expect(ios17.isPasskeyPrfPlatformSupported()).toBe(false);
		expect(
			await ios17.sealPasskeyReadyHint({
				secret: vectors.readyHint.secretBase64Url,
				passkeyReady: true,
			}),
		).toBeNull();
		expect(mockModule.sealPasskeyReadyHint).not.toHaveBeenCalled();

		const { native: android33 } = loadNativeAndReport({
			os: 'android',
			version: 33,
			nativeModule: mockModule,
		});
		expect(android33.isPasskeyPrfPlatformSupported()).toBe(false);
		expect(
			await android33.sealPasskeyReport({
				epk: vectors.report.epk,
				nonce: Buffer.from(vectors.report.nonceHex, 'hex').toString('base64url'),
				rpId: vectors.report.rpId,
				reason: vectors.report.reason,
			}),
		).toBeNull();
		expect(mockModule.sealRefusalReport).not.toHaveBeenCalled();
		expect(
			await android33.sealPasskeyReadyHint({
				secret: vectors.readyHint.secretBase64Url,
				passkeyReady: true,
			}),
		).toBeNull();
		expect(mockModule.sealPasskeyReadyHint).not.toHaveBeenCalled();
	});

	it.each([
		{ os: 'ios' as const, version: '18.0' },
		{ os: 'android' as const, version: 34 },
	])(
		'calls sealPasskeyReadyHint with 2 arguments on $os and fails closed on invalid output',
		async ({ os, version }) => {
			const readyBytes = Buffer.from(vectors.readyHint.ready.bodyHex, 'hex');
			const mockModule = {
				sealPasskeyReadyHint: jest.fn(async () => readyBytes.toString('base64')),
			};
			const { native } = loadNativeAndReport({ os, version, nativeModule: mockModule });

			expect(native.isPasskeyPrfPlatformSupported()).toBe(true);
			const sealed = await native.sealPasskeyReadyHint({
				secret: vectors.readyHint.secretBase64Url,
				passkeyReady: true,
			});
			expect(mockModule.sealPasskeyReadyHint).toHaveBeenCalledWith(
				vectors.readyHint.secretBase64Url,
				true,
			);
			expect(sealed).not.toBeNull();
			expect(Buffer.from(sealed!).toString('hex')).toBe(vectors.readyHint.ready.bodyHex);

			mockModule.sealPasskeyReadyHint.mockResolvedValueOnce(null as unknown as string);
			expect(
				await native.sealPasskeyReadyHint({
					secret: vectors.readyHint.secretBase64Url,
					passkeyReady: false,
				}),
			).toBeNull();

			mockModule.sealPasskeyReadyHint.mockResolvedValueOnce(Buffer.alloc(16).toString('base64'));
			expect(
				await native.sealPasskeyReadyHint({
					secret: vectors.readyHint.secretBase64Url,
					passkeyReady: false,
				}),
			).toBeNull();

			mockModule.sealPasskeyReadyHint.mockRejectedValueOnce(new Error('crypto failure'));
			expect(
				await native.sealPasskeyReadyHint({
					secret: vectors.readyHint.secretBase64Url,
					passkeyReady: false,
				}),
			).toBeNull();
		},
	);

	it.each([
		{ os: 'ios' as const, version: '18.0' },
		{ os: 'android' as const, version: 34 },
	])(
		'posts sealed relay bytes via the native no-redirect bridge on $os and fails closed on errors',
		async ({ os, version }) => {
			const payload = new Uint8Array([1, 2, 3, 4]);
			const mockModule = {
				postRelayBytes: jest.fn(async () => true),
			};
			const { native } = loadNativeAndReport({ os, version, nativeModule: mockModule });

			expect(
				await native.postPasskeyRelayBytes({
					url: vectors.readyHint.url,
					body: payload,
					timeoutMs: 1500,
				}),
			).toBe(true);
			expect(mockModule.postRelayBytes).toHaveBeenCalledWith(
				vectors.readyHint.url,
				Buffer.from(payload).toString('base64'),
				1500,
			);

			expect(
				await native.postPasskeyRelayBytes({
					url: vectors.readyHint.url,
					body: new Uint8Array(0),
					timeoutMs: 1500,
				}),
			).toBe(false);

			mockModule.postRelayBytes.mockRejectedValueOnce(new Error('redirect blocked'));
			expect(
				await native.postPasskeyRelayBytes({
					url: vectors.readyHint.url,
					body: payload,
					timeoutMs: 1500,
				}),
			).toBe(false);
		},
	);

	it('uses the native no-redirect transport by default for Android refusal reports without touching global fetch', async () => {
		const sealedBytes = Buffer.from(vectors.report.bodyHex, 'hex');
		const mockModule = {
			cancelRequest: jest.fn(async () => true),
			sealRefusalReport: jest.fn(async () => sealedBytes.toString('base64')),
			postRelayBytes: jest.fn(async () => true),
		};
		const globalFetchSpy = jest.spyOn(globalThis, 'fetch');
		try {
			const { report } = loadNativeAndReport({
				os: 'android',
				version: 34,
				nativeModule: mockModule,
			});

			await report.refusePasskeyRequest({
				requestId: 'req-native-post',
				envelope: vectors.envelope.base64url,
				rpId: vectors.report.rpId,
				reason: 'client_id_mismatch',
			});
			await new Promise(resolve => setImmediate(resolve));

			expect(mockModule.postRelayBytes).toHaveBeenCalledWith(
				vectors.report.url,
				sealedBytes.toString('base64'),
				report.REPORT_TIMEOUT_MS,
			);
			expect(globalFetchSpy).not.toHaveBeenCalled();
		} finally {
			globalFetchSpy.mockRestore();
		}
	});

	it('forwards prunePasskeyIdentity and clearPasskeyState to the native module and fails safely if absent', async () => {
		const mockModule = {
			pruneIdentity: jest.fn(async () => true),
			clearPasskeyState: jest.fn(async () => true),
		};
		const { native } = loadNativeAndReport({
			os: 'ios',
			version: '17.4',
			nativeModule: mockModule,
		});
		expect(await native.prunePasskeyIdentity('o1gg')).toBe(true);
		expect(mockModule.pruneIdentity).toHaveBeenCalledWith('o1gg');
		expect(await native.clearPasskeyState()).toBe(true);
		expect(mockModule.clearPasskeyState).toHaveBeenCalledTimes(1);

		const { native: missingNative } = loadNativeAndReport({
			os: 'ios',
			version: '17.4',
			nativeModule: undefined,
		});
		expect(await missingNative.prunePasskeyIdentity('o1gg')).toBe(false);
		expect(await missingNative.clearPasskeyState()).toBe(false);
	});

	it('routes enablePasskeyProvider and requestEnablePasskeyProvider across iOS 18+, iOS 17, Android 14+, and fallback cases', async () => {
		const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
		const makeEnableModule = ({
			requestResult,
			requestError,
			storeEnabled = false,
			includeRequestEnable = true,
		}: {
			requestResult?: { enabled: boolean | null; openedSettings: boolean };
			requestError?: Error;
			storeEnabled?: boolean;
			includeRequestEnable?: boolean;
		}) => ({
			...(includeRequestEnable
				? {
						requestEnableProvider: jest.fn(async () => {
							if (requestError) throw requestError;
							return requestResult;
						}),
					}
				: {}),
			openProviderSettings: jest.fn(async () => true),
			getProviderStatus: jest.fn(async () => ({
				supported: true,
				enabled: storeEnabled,
				prfSupported: true,
			})),
		});

		try {
			const cases: Array<{
				os: 'ios' | 'android';
				version: string | number;
				mockModule: Record<string, jest.Mock> | undefined;
				inAppSupported: boolean;
				expected: { enabled: boolean | null; openedSettings: boolean };
				openCalls?: number;
				statusCalls?: number;
				requestCalls?: number;
				expectWarn?: boolean;
			}> = [
				{
					os: 'ios',
					version: '18.2',
					mockModule: makeEnableModule({ requestResult: { enabled: true, openedSettings: false }, storeEnabled: true }),
					inAppSupported: true,
					expected: { enabled: true, openedSettings: false },
					requestCalls: 1,
					openCalls: 0,
				},
				{
					os: 'ios',
					version: '26.5',
					mockModule: makeEnableModule({ requestResult: { enabled: false, openedSettings: true } }),
					inAppSupported: true,
					expected: { enabled: false, openedSettings: true },
					requestCalls: 1,
					openCalls: 0,
				},
				{
					os: 'ios',
					version: '26.5',
					mockModule: makeEnableModule({ requestResult: { enabled: false, openedSettings: false } }),
					inAppSupported: true,
					expected: { enabled: null, openedSettings: true },
					statusCalls: 1,
					openCalls: 1,
					expectWarn: true,
				},
				{
					os: 'ios',
					version: '18.2',
					mockModule: makeEnableModule({ requestResult: { enabled: false, openedSettings: false }, storeEnabled: true }),
					inAppSupported: true,
					expected: { enabled: true, openedSettings: false },
					statusCalls: 1,
					openCalls: 0,
				},
				{
					os: 'ios',
					version: '18.2',
					mockModule: makeEnableModule({ requestError: new Error('bridge error') }),
					inAppSupported: true,
					expected: { enabled: null, openedSettings: true },
					openCalls: 1,
					expectWarn: true,
				},
				{
					os: 'ios',
					version: '17.5',
					mockModule: makeEnableModule({ requestResult: { enabled: null, openedSettings: true } }),
					inAppSupported: false,
					expected: { enabled: null, openedSettings: true },
					requestCalls: 1,
				},
				{
					os: 'android',
					version: 34,
					mockModule: makeEnableModule({ includeRequestEnable: false }),
					inAppSupported: false,
					expected: { enabled: null, openedSettings: true },
					openCalls: 1,
				},
				{
					os: 'ios',
					version: '18.0',
					mockModule: undefined,
					inAppSupported: false,
					expected: { enabled: null, openedSettings: false },
				},
			];

			for (const c of cases) {
				warnSpy.mockClear();
				const { native } = loadNativeAndReport({ os: c.os, version: c.version, nativeModule: c.mockModule });
				expect(native.isPasskeyInAppEnableSupported()).toBe(c.inAppSupported);
				expect(await native.enablePasskeyProvider()).toEqual(c.expected);
				if (c.requestCalls !== undefined) expect(c.mockModule?.requestEnableProvider).toHaveBeenCalledTimes(c.requestCalls);
				if (c.openCalls !== undefined) expect(c.mockModule?.openProviderSettings).toHaveBeenCalledTimes(c.openCalls);
				if (c.statusCalls !== undefined) expect(c.mockModule?.getProviderStatus).toHaveBeenCalledTimes(c.statusCalls);
				if (c.expectWarn) expect(warnSpy).toHaveBeenCalled();
			}

			const alreadyEnabledModule = makeEnableModule({ requestResult: { enabled: true, openedSettings: false } });
			const { native } = loadNativeAndReport({ os: 'ios', version: '18.3', nativeModule: alreadyEnabledModule });
			expect(await native.enablePasskeyProvider({ alreadyEnabled: true })).toEqual({
				enabled: true,
				openedSettings: true,
			});
			expect(alreadyEnabledModule.openProviderSettings).toHaveBeenCalledTimes(1);
			expect(alreadyEnabledModule.requestEnableProvider).not.toHaveBeenCalled();
		} finally {
			warnSpy.mockRestore();
		}
	});
});
