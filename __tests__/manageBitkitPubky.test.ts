import { err, ok } from '@synonymdev/result';
import type { DispatchEnrollmentReview, ManageRequest } from '../src/utils/dispatch';
import type { Pubky } from '../src/types/pubky';

const PUBKY = 'arfs4gduk4a9mhqxdxhkx6j9dq8f1g7k4bnhz5cjxe3aqyjgmbuo';
const SECRET = 'a'.repeat(64);
const OTHER_SECRET = 'b'.repeat(64);
const HOMESERVER = 'pbkdgr9ubmtpkrx9zjsgxhxd6zfkmqg1tgmnh1ysnnhzuxeaikoy';
const RING = 'cd'.repeat(16);
/** The IDs that they sign with. An app has a new one when it takes the pubky back. */
const mockSignerIds = { ring: RING, bitkit: 'ab'.repeat(16), 'bitkit again': 'ef'.repeat(16) };
const KEY_ENTRY = `pubky-secret:${PUBKY}`;
const PHRASE = 'one two three four five six seven eight nine ten eleven twelve';

const newPhone = () => ({
	/** What Ring's store saved. */
	store: undefined as string | undefined,
	/** How often writing it still fails. */
	storeFailures: 0,
	keychain: new Map<string, string>(),
	/** Whether the keychain can't remove anything now. */
	isKeychainStuck: false,
	/** The key that each Bitkit on the phone shares. */
	bitkits: new Map([['to.bitkit', SECRET]]),
	/** The keys that Ring shares. */
	shared: new Map<string, string>(),
	/** Who signs for the pubky at the Dispatch. Nobody while it has no account there. */
	signer: 'bitkit' as keyof typeof mockSignerIds | undefined,
	/** The apps that a take-over can't keep connected, as nobody has their certificates. */
	unkept: [] as string[],
	/** Whether the Dispatch lost the account, and has yet to start it again. */
	isLost: false,
	/** The apps that native names until the user connects them again. */
	unconnected: [] as string[],
	isOnline: true,
	homeserver: HOMESERVER,
	profileName: 'Anna',
});
/** All that is left when Ring is closed, on the phone and online. */
let mockPhone = newPhone();
/** Which Ring is open: one that was closed does nothing any more. */
let mockRun = 0;

type Step = 'authenticate' | 'read' | 'save' | 'store' | 'sign';
/** What happens at a step: after it, except before the Dispatch hears that Ring signs. */
let mockAt: Partial<Record<Step, () => unknown>> = {};
const mockCalls = {
	takeOver: jest.fn(),
	restore: jest.fn(),
	resume: jest.fn(),
	installId: jest.fn(),
	toast: jest.fn(),
	/** What each take-over or restore told native that the user agreed to. */
	agreed: jest.fn(),
	approve: jest.fn(),
	alert: jest.fn(),
};
const mockWhileOpen = () => {
	const run = mockRun;
	const never = new Promise<never>(() => undefined);
	return async <T>(call: () => T | Promise<T>, step?: Step): Promise<T> => {
		if (run !== mockRun) return never;
		const result = await call();
		if (step) await mockAt[step]?.();
		return run === mockRun ? result : never;
	};
};
const isOwn = (saved?: string): boolean => {
	const pubky = saved && JSON.parse(JSON.parse(saved).pubky ?? '{}').pubkys?.[PUBKY];
	return !!pubky && !pubky.sourceApp;
};
const mockStorage = () => {
	const run = mockRun;
	return {
		getItem: async () => mockPhone.store,
		removeItem: async () => undefined,
		// Like MMKV, which writes at once and throws when it can't.
		setItem: (_: string, value: string) => {
			if (run !== mockRun) return Promise.resolve(true);
			if (mockPhone.storeFailures) {
				mockPhone.storeFailures -= 1;
				throw new Error('Failed to set value for key "persist:root"!');
			}
			const isNew = isOwn(value) && !isOwn(mockPhone.store);
			mockPhone.store = value;
			if (isNew) mockAt.store?.();
			return Promise.resolve(true);
		},
	};
};
const mockSharedPubky = () => {
	const whileOpen = mockWhileOpen();
	return {
		listExternal: () =>
			whileOpen(() => [...mockPhone.bitkits.keys()].map(sourceApp => ({ pubky: PUBKY, sourceApp }))),
		getExternalSecret: (_: string, sourceApp: string) =>
			whileOpen(() => mockPhone.bitkits.get(sourceApp) ?? '', 'read'),
		getBitkitSignerIds: () => whileOpen(() => (mockPhone.bitkits.size ? [mockSignerIds.bitkit] : [])),
		getBitkitApps: () => whileOpen(() => []),
		setOwned: (pubky: string, secret: string) => whileOpen(() => mockPhone.shared.set(pubky, secret)),
		removeOwned: (pubky: string) => whileOpen(() => mockPhone.shared.delete(pubky)),
		removeAllOwned: () => whileOpen(() => mockPhone.shared.clear()),
	};
};
const mockNativePubky = () => {
	const whileOpen = mockWhileOpen();
	const offline = () => err('dispatch-pending/retry: offline');
	const record = (signerId: string): string => {
		const base64Url = (bytes: Buffer): string => bytes.toString('base64url');
		const body = { signer: base64Url(Buffer.from(signerId, 'hex')), apps: [] };
		return JSON.stringify({ body: base64Url(Buffer.from(JSON.stringify(body))) });
	};
	const text = (error: Error | string): string => (typeof error === 'string' ? error : error.message);
	/** Ring signs from now on, unless that disconnects apps and the user didn't agree to exactly that. */
	const sign = (agreed?: string) => {
		const lost = mockPhone.unkept;
		const survey = `${mockPhone.signer} without ${lost}`;
		if (lost.length && agreed !== survey) return ok({ state: 'confirm', reconnect: [], lost, survey });
		mockPhone.signer = 'ring';
		mockPhone.unkept = [];
		mockPhone.unconnected.push(...lost);
		return ok({ state: 'signing', reconnect: [...mockPhone.unconnected] });
	};
	const accountLost = 'dispatch-refused/account-lost: x';
	/** The lost account starts again. That needs no yes: its apps are cut off already. */
	const startAgain = (): void => {
		mockPhone.isLost = false;
		mockPhone.unconnected.push(...mockPhone.unkept.splice(0));
	};
	return {
		getPublicKeyFromSecretKey: async (secret: string) =>
			ok({ public_key: secret === SECRET ? PUBKY : 'another-pubky' }),
		mnemonicPhraseToKeypair: async () => ok({ secret_key: SECRET, public_key: PUBKY }),
		generateSecretKey: async () => ok({ secret_key: 'e'.repeat(64) }),
		getHomeserver: () => whileOpen(() => (mockPhone.isOnline ? ok(mockPhone.homeserver) : err('offline'))),
		signIn: () =>
			whileOpen(() =>
				ok({ grant_id: 'grant', grant_secret: 'session', capabilities: [], homeserver: mockPhone.homeserver }),
			),
		get: (url: string) =>
			whileOpen(() => {
				if (!mockPhone.isOnline) return err('offline');
				if (url.endsWith('/profile.json')) return ok(JSON.stringify({ name: mockPhone.profileName }));
				if (!mockPhone.signer) return err('not found');
				return ok(record(mockSignerIds[mockPhone.signer]));
			}),
		dispatchPending: (error: Error | string) => /dispatch-pending\/([a-z-]+):/.exec(text(error))?.[1],
		dispatchRefusal: (error: Error | string) => /dispatch-refused\/([a-z-]+):/.exec(text(error))?.[1],
		dispatchLabelHolder: () => undefined,
		dispatchInstallId: (secret: string) => {
			mockCalls.installId(secret);
			return whileOpen(() => ok(mockPhone.signer === 'ring' ? RING : undefined));
		},
		dispatchTakeOverSigning: async (secret: string, _dir: string, _key: string, agreed?: string) => {
			mockCalls.agreed(agreed);
			// What Ring has at the moment it starts to sign.
			mockCalls.takeOver(secret, { key: mockPhone.keychain.get(KEY_ENTRY), isOwn: isOwn(mockPhone.store) });
			await whileOpen(() => undefined, 'sign');
			return whileOpen(() => {
				if (!mockPhone.isOnline) return offline();
				if (!mockPhone.signer) return ok({ state: 'none', reconnect: [] });
				return sign(agreed);
			});
		},
		dispatchRestore: async (
			secret: string,
			_dir: string,
			_key: string,
			replaces?: string,
			agreed?: string,
			isStart?: boolean,
		) => {
			mockCalls.restore(secret);
			mockCalls.agreed(agreed);
			if (mockPhone.isOnline && mockPhone.isLost && isStart) await whileOpen(startAgain, 'sign');
			return whileOpen(() => {
				if (!mockPhone.isOnline) return offline();
				if (mockPhone.isLost) return err(accountLost);
				if (!mockPhone.signer) return ok({ state: 'none', reconnect: [] });
				if (![RING, replaces].includes(mockSignerIds[mockPhone.signer])) return ok({ state: 'other', reconnect: [] });
				return sign(agreed);
			});
		},
		dispatchApproveRequest: () => {
			mockCalls.approve();
			return whileOpen(() => ok('done'));
		},
		dispatchResume: (secret: string) => {
			mockCalls.resume(secret);
			return whileOpen(() => ok({ approvals: [], due: mockPhone.isLost ? accountLost : null }));
		},
		dispatchAppEnrolled: () => whileOpen(() => ok(false)),
		dispatchEnrolledApps: () => whileOpen(() => ok([])),
	};
};
const mockDeviceAuth = () => {
	class DeviceAuthError extends Error {
		constructor(readonly code: string) {
			super(code);
		}
	}
	const whileOpen = mockWhileOpen();
	return { DeviceAuthError, requireDeviceAuthentication: () => whileOpen(() => true, 'authenticate') };
};
jest.mock('immer', () => jest.requireActual('../node_modules/immer/dist/cjs/index.js'));
jest.mock('react-native', () => ({
	NativeModules: { SharedPubky: mockSharedPubky(), AppInfo: { applicationId: 'to.pubky.ring' } },
	Platform: { OS: 'ios', Version: '18.0' },
	AppState: { currentState: 'active', addEventListener: () => ({ remove: () => undefined }) },
	Alert: { alert: (...args: unknown[]) => mockCalls.alert(...args) },
}));
jest.mock('../src/sheets/sheetNavigation.tsx', () => ({ isSheetOpen: () => false }));
jest.mock('react-native-keychain', () => {
	const whileOpen = mockWhileOpen();
	return {
		__esModule: true,
		default: {
			getAllGenericPasswordServices: jest.fn(() => whileOpen(() => [...mockPhone.keychain.keys()])),
			getGenericPassword: jest.fn(({ service }: { service: string }) =>
				whileOpen(() => {
					const password = mockPhone.keychain.get(service);
					return password ? { service, username: service, password } : false;
				}),
			),
			setGenericPassword: jest.fn((service: string, password: string) =>
				whileOpen(
					() => {
						mockPhone.keychain.set(service, password);
						return { service };
					},
					service.startsWith('pubky-secret:') ? 'save' : undefined,
				),
			),
			resetGenericPassword: jest.fn(({ service }: { service: string }) =>
				whileOpen(() => {
					if (mockPhone.isKeychainStuck) throw new Error('Keychain is not available');
					mockPhone.keychain.delete(service);
					return true;
				}),
			),
		},
	};
});
jest.mock('../src/store/mmkv-storage', () => ({ reduxStorage: mockStorage() }));
jest.mock('@dr.pogodin/react-native-fs', () => ({
	DocumentDirectoryPath: '/docs',
	LibraryDirectoryPath: '/library',
	exists: jest.fn(async () => false),
	moveFile: jest.fn(async () => undefined),
	unlink: jest.fn(async () => undefined),
}));
jest.mock('@synonymdev/react-native-pubky', () => mockNativePubky());
jest.mock('@synonymdev/react-native-toast', () => ({ showToast: (toast: unknown) => mockCalls.toast(toast) }));
jest.mock('uuid', () => ({ v5: (text: string) => `id of ${text}` }));
jest.mock('../src/i18n', () => ({ __esModule: true, default: { t: (key: string) => key } }));
jest.mock('../src/utils/helpers.ts', () => ({ checkNetworkConnection: jest.fn(async () => mockPhone.isOnline) }));
jest.mock('../src/utils/authorizedGrants.ts', () => ({
	refreshAuthorizedGrants: jest.fn(async () => undefined),
	showChangedApps: jest.fn(async () => undefined),
}));
jest.mock('../src/utils/deviceAuth.ts', () => mockDeviceAuth());

const settle = async (): Promise<void> => {
	for (let turn = 0; turn < 20; turn++) await new Promise(setImmediate);
};

/** Open Ring with what the phone has saved, up to the first screen. */
const openRing = async () => {
	mockRun += 1;
	jest.resetModules();
	const { store, persistor }: typeof import('../src/store') = require('../src/store');
	const pubkys: typeof import('../src/utils/pubky') = require('../src/utils/pubky');
	const manage: typeof import('../src/utils/manageInRing') = require('../src/utils/manageInRing');
	const helpers: typeof import('../src/utils/store-helpers') = require('../src/utils/store-helpers');
	const { DeviceAuthError }: typeof import('../src/utils/deviceAuth') = require('../src/utils/deviceAuth');
	const { approveDispatchEnrollment, wipeDispatchStore }: typeof import('../src/utils/dispatch') =
		require('../src/utils/dispatch');
	const { wipeKeychain }: typeof import('../src/utils/keychain') = require('../src/utils/keychain');
	const { resetPubkys }: typeof import('../src/store/slices/pubkysSlice') = require('../src/store/slices/pubkysSlice');
	while (!persistor.getState().bootstrapped) await new Promise(setImmediate);
	const { dispatch } = store;
	const all = helpers.getAllPubkysFromStore;
	return {
		all,
		pubky: (): Pubky | undefined => all()[PUBKY],
		/** What Ring does when it is opened. */
		start: async () => {
			await pubkys.publishAllOwnedPubkys(all());
			await manage.finishManageInRing(dispatch);
			await manage.resumeAllDispatch(dispatch);
			await settle();
		},
		use: async (sourceApp = 'to.bitkit') => {
			await pubkys.adoptExternalPubky({ pubky: PUBKY, sourceApp, dispatch });
			await helpers.flushStore();
		},
		/** The question of the first screen, which counts as asked once it is there. */
		ask: async () => {
			const pubky = await manage.findPubkyToAskAbout();
			if (pubky) helpers.setPubkyDataInStore(pubky, { manageInRingAsked: true });
			await helpers.flushStore();
			return pubky;
		},
		manage: async (request?: ManageRequest) => {
			await manage.manageInRing(PUBKY, dispatch, request);
			await settle();
		},
		/** What the screen that is open says, once it is free. */
		tell: async () => {
			const isTold = manage.tellReconnects();
			await settle();
			return isTold;
		},
		/** Approve an app that asked to be connected. */
		approve: () =>
			approveDispatchEnrollment(
				'pubkyauth://x',
				PUBKY,
				SECRET,
				{ dir: '/library/dispatch-signer', key: 'k' },
				{ clientId: 'new.example' } as DispatchEnrollmentReview,
			),
		import: () => pubkys.importPubky({ secretKey: SECRET, mnemonic: PHRASE, dispatch }),
		prune: (snapshot = all()) => pubkys.pruneMissingExternalPubkys(snapshot, dispatch),
		remove: () => pubkys.deletePubky(PUBKY, dispatch),
		rename: (name: string) => helpers.setPubkyDataInStore(PUBKY, { name }),
		save: helpers.flushStore,
		cancelled: () => new DeviceAuthError('cancelled'),
		/** As the settings do. */
		wipe: async () => {
			const wiped = await wipeDispatchStore(wipeKeychain);
			if (wiped.isOk()) dispatch(resetPubkys());
		},
	};
};
type OpenRing = Awaited<ReturnType<typeof openRing>>;

const closeRing = (): void => {
	mockRun += 1;
};
/** What a Ring that is opened next finds. */
const saved = (): Pubky | undefined =>
	mockPhone.store ? JSON.parse(JSON.parse(mockPhone.store).pubky).pubkys[PUBKY] : undefined;
const shownTexts = (): string[] => mockCalls.toast.mock.calls.map(([toast]) => toast.description);

/** Bitkit still has the pubky to itself, and Ring only refers to it. */
const expectReference = (ring: OpenRing): void => {
	expect(ring.pubky()?.sourceApp).toBe('to.bitkit');
	expect(saved()?.sourceApp).toBe('to.bitkit');
	expect(ring.pubky()?.dispatchNotice).toBeUndefined();
	expect(mockPhone.keychain.has(KEY_ENTRY)).toBe(false);
	expect(mockPhone.shared.size).toBe(0);
	expect(mockPhone.signer).toBe('bitkit');
	expect(mockCalls.takeOver).not.toHaveBeenCalled();
};
/** Ring has the key itself, and signs. */
const expectOwn = (ring: OpenRing): void => {
	expect(ring.pubky()).toBeDefined();
	expect(ring.pubky()?.sourceApp).toBeUndefined();
	expect(saved()?.sourceApp).toBeUndefined();
	expect(ring.pubky()?.dispatchNotice).toBeUndefined();
	expect(mockPhone.keychain.get(KEY_ENTRY)).toBe(SECRET);
	expect(mockPhone.shared.get(PUBKY)).toBe(SECRET);
	expect(mockPhone.signer).toBe('ring');
};

let ring: OpenRing;

beforeEach(async () => {
	mockPhone = newPhone();
	mockAt = {};
	jest.clearAllMocks();
	jest.spyOn(console, 'error').mockImplementation(() => undefined);
	jest.spyOn(console, 'log').mockImplementation(() => undefined);
	ring = await openRing();
	await ring.use();
});
afterEach(() => {
	closeRing();
	jest.restoreAllMocks();
});

it('stays with Bitkit when it is only used in Ring', async () => {
	await settle();
	expectReference(ring);
	expect(ring.pubky()?.manageInRingAsked).toBeUndefined();
	expect(mockCalls.restore).not.toHaveBeenCalled();
});

describe('the question', () => {
	it('comes once, and "Not now" leaves the pubky with Bitkit', async () => {
		expect(await ring.ask()).toBe(PUBKY);
		expect(await ring.ask()).toBeUndefined();
		expectReference(ring);

		ring = await openRing();
		await ring.start();
		expect(await ring.ask()).toBeUndefined();
		expectReference(ring);
		// The button is there all the same.
		await ring.manage();
		expectOwn(ring);
	});

	it.each<[string, () => void]>([
		['another phone manages it', () => (mockPhone.signer = 'ring')],
		['it has no account yet', () => (mockPhone.signer = undefined)],
		['the phone is offline', () => (mockPhone.isOnline = false)],
	])('waits while %s', async (_, given) => {
		given();
		expect(await ring.ask()).toBeUndefined();
		expect(ring.pubky()?.manageInRingAsked).toBeUndefined();
	});
});

describe('"Manage in Ring"', () => {
	it('has Ring keep the key and save that it is its own before it signs', async () => {
		await ring.ask();
		await ring.manage();
		expectOwn(ring);
		expect(mockCalls.takeOver.mock.calls).toEqual([[SECRET, { key: SECRET, isOwn: true }]]);
		expect(shownTexts()).toEqual([]);
		// Nobody has a backup of Ring's copy.
		expect(ring.pubky()).toMatchObject({ backupPreference: 'encryptedFile', isBackedUp: false });
		// Ring can list its apps.
		expect(ring.pubky()).toMatchObject({ signedUp: true, homeserver: HOMESERVER });
		expect(ring.pubky()?.sessions).toHaveLength(1);
		expect(mockPhone.keychain.has(`pubky-session:${PUBKY}:id of session`)).toBe(true);
		expect(await ring.ask()).toBeUndefined();
	});

	it('is saved in one step: never as its own without the open take-over', async () => {
		const atStore = jest.fn();
		mockAt.store = () => atStore(saved());
		await ring.manage();
		expect(atStore.mock.calls).toEqual([
			[
				expect.objectContaining({
					dispatchNotice: 'takeover-failed',
					dispatchTakeOverFrom: mockSignerIds.bitkit,
					manageInRingAsked: true,
				}),
			],
		]);
	});

	it('takes the profile name instead of the default one, and leaves one that the user gave it', async () => {
		mockPhone.homeserver = 'ufibwbmed6jeq9k4p583go95wofakh9fwpp4k734trq79pd9u1uy';
		await ring.manage();
		expect(ring.pubky()?.name).toBe('Anna');

		await ring.remove();
		await settle();
		await ring.use();
		ring.rename('Shop');
		await ring.manage();
		expect(ring.pubky()).toMatchObject({ name: 'Shop', sourceApp: undefined });
	});

	it('takes the key of the Bitkit whose pubky Ring uses', async () => {
		mockPhone.bitkits = new Map([
			['to.bitkit', OTHER_SECRET],
			['to.bitkit.dev', SECRET],
		]);
		await ring.manage();
		expect(shownTexts()).toEqual(['manageInRing.failed']);
		expectReference(ring);

		await ring.remove();
		await ring.use('to.bitkit.dev');
		await ring.manage();
		expectOwn(ring);
	});

	it('changes nothing when the user cancels the device authentication', async () => {
		mockAt.authenticate = () => {
			throw ring.cancelled();
		};
		await ring.manage();
		expectReference(ring);
		expect(shownTexts()).toEqual([]);
		// Nobody asked yet.
		expect(await ring.ask()).toBe(PUBKY);
	});

	it.each<[string, () => void]>([
		['is missing', () => mockPhone.bitkits.clear()],
		['makes another pubky', () => mockPhone.bitkits.set('to.bitkit', OTHER_SECRET)],
		['is no key', () => mockPhone.bitkits.set('to.bitkit', 'A'.repeat(64))],
	])('changes nothing when the shared key %s', async (_, given) => {
		given();
		await ring.manage();
		expectReference(ring);
		expect(shownTexts()).toEqual(['manageInRing.failed']);
	});

	it('changes nothing when the keychain does not keep the key', async () => {
		mockAt.save = () => mockPhone.keychain.set(KEY_ENTRY, OTHER_SECRET);
		await ring.manage();
		expectReference(ring);
		expect(shownTexts()).toEqual(['manageInRing.failed']);

		mockAt = {};
		await ring.manage();
		expectOwn(ring);
	});

	it.each([1, 2])('changes nothing when that cannot be saved (%d)', async failures => {
		mockAt.save = () => (mockPhone.storeFailures = failures);
		const before = ring.pubky();
		await ring.manage();
		expectReference(ring);
		expect(ring.pubky()).toEqual(before);
		expect(shownTexts()).toEqual(['manageInRing.failed']);

		mockAt = {};
		await ring.manage();
		expectOwn(ring);
	});

	it('leaves a key that the keychain held before when that cannot be saved', async () => {
		mockPhone.keychain.set(KEY_ENTRY, SECRET);
		mockAt.read = () => (mockPhone.storeFailures = 1);
		await ring.manage();
		expect(ring.pubky()?.sourceApp).toBe('to.bitkit');
		expect(mockPhone.keychain.get(KEY_ENTRY)).toBe(SECRET);
		expect(mockCalls.takeOver).not.toHaveBeenCalled();
	});

	it('has the pubky and its button when the phone is offline, and goes on once it is not', async () => {
		mockPhone.isOnline = false;
		await ring.manage();
		expect(ring.pubky()).toMatchObject({ sourceApp: undefined, dispatchNotice: 'takeover-failed' });
		expect(mockPhone.keychain.get(KEY_ENTRY)).toBe(SECRET);
		expect(shownTexts()).toEqual(['manageInRing.failed']);

		ring = await openRing();
		await ring.start();
		expect(ring.pubky()?.dispatchNotice).toBe('takeover-failed');
		mockPhone.isOnline = true;
		ring = await openRing();
		await ring.start();
		expectOwn(ring);
	});

	it('asks again when Bitkit sets up an account for a pubky that had none', async () => {
		mockPhone.signer = undefined;
		await ring.manage();
		expect(ring.pubky()).toMatchObject({ sourceApp: undefined, dispatchNotice: undefined });
		expect(shownTexts()).toEqual([]);
		expect(await ring.ask()).toBeUndefined();

		mockPhone.signer = 'bitkit';
		expect(await ring.ask()).toBe(PUBKY);
		// The button on its page.
		expect(ring.pubky()?.dispatchNotice).toBe('other');
		await ring.manage();
		expectOwn(ring);
	});
});

describe('"Manage in Ring" would disconnect apps', () => {
	const shown = (): string | undefined => mockCalls.alert.mock.lastCall?.[1];
	const press = async (text: string): Promise<void> => {
		const buttons: { text: string; onPress?: () => void }[] = mockCalls.alert.mock.lastCall?.[2] ?? [];
		buttons.find(button => button.text === text)?.onPress?.();
		await settle();
	};
	const agreed = (): unknown[] => mockCalls.agreed.mock.calls.map(([survey]) => survey);
	/** The pubky is Ring's own, but nothing changed at the Dispatch, and no start goes on by itself. */
	const expectLeft = (signer = 'bitkit'): void => {
		expect(mockPhone.signer).toBe(signer);
		expect(mockPhone.unkept).not.toEqual([]);
		expect([ring.pubky()?.sourceApp, ring.pubky()?.dispatchNotice]).toEqual([undefined, 'other']);
		expect(saved()?.dispatchNotice).not.toBe('takeover-failed');
	};
	/** Tap the button, up to the question. */
	const tap = async (): Promise<void> => {
		ring.manage();
		await settle();
	};
	beforeEach(async () => {
		mockPhone.unkept = ['shop.example'];
		await tap();
	});

	it('Ring asks first, and a yes is for exactly those', async () => {
		expect(shown()).toBe('manageInRing.losesApps');
		expectLeft();
		expect(saved()?.dispatchNotice).toBe('other');
		await press('manageInRing.confirm');
		expectOwn(ring);
		expect(ring.pubky()?.dispatchReconnect).toEqual(['shop.example']);
		// They know.
		expect(await ring.tell()).toBe(false);
		expect(agreed()).toEqual([undefined, 'bitkit without shop.example']);
		expect(mockCalls.alert).toHaveBeenCalledTimes(1);
		expect(shownTexts()).toEqual([]);
	});

	it.each<[string, () => unknown]>([
		['"Not now"', () => press('manageInRing.later')],
		['another alert in its place', () => mockCalls.alert.mock.lastCall?.[3]?.onDismiss?.()],
		['closing Ring', () => closeRing()],
	])('%s is a no: no start and no run goes on, until the user taps again', async (_, decline) => {
		await decline();
		await settle();
		expect(shownTexts()).toEqual([]);
		for (let starts = 0; starts < 2; starts++) {
			ring = await openRing();
			await ring.start();
			expectLeft();
		}
		expect(agreed()).toEqual([undefined]);
		expect(mockCalls.alert).toHaveBeenCalledTimes(1);

		await tap();
		expect(mockCalls.alert).toHaveBeenCalledTimes(2);
		await press('manageInRing.confirm');
		expectOwn(ring);
	});

	it.each<[string, () => void]>([
		['the phone was offline', () => (mockPhone.isOnline = false)],
		['Ring was closed', () => (mockAt.sign = closeRing)],
	])('after a yes that failed as %s, no start uses that yes', async (_, given) => {
		given();
		await press('manageInRing.confirm');
		expect(saved()?.dispatchNotice).toBe('takeover-failed');
		expect(mockPhone.signer).toBe('bitkit');
		mockAt = {};
		mockPhone.isOnline = true;
		for (let starts = 0; starts < 2; starts++) {
			ring = await openRing();
			await ring.start();
			expectLeft();
		}
		expect(agreed()).toEqual([undefined, 'bitkit without shop.example', undefined]);
		expect(mockCalls.alert).toHaveBeenCalledTimes(1);
	});

	it.each<[string, () => void]>([
		['another one took the pubky over', () => (mockPhone.signer = 'bitkit again')],
		['another app would go, too', () => (mockPhone.unkept = ['shop.example', 'new.example'])],
	])('Ring asks anew when %s meanwhile', async (_, change) => {
		change();
		const { signer, unkept } = mockPhone;
		await press('manageInRing.confirm');
		expect(mockCalls.alert).toHaveBeenCalledTimes(2);
		expectLeft(signer);
		await press('manageInRing.confirm');
		expectOwn(ring);
		expect(agreed()).toEqual([undefined, 'bitkit without shop.example', `${signer} without ${unkept}`]);
	});

	it.each<[string, (at: OpenRing) => Promise<unknown>]>([
		['deleted', at => at.remove()],
		['wiped', at => at.wipe()],
	])('nothing is sent for a pubky that was %s meanwhile', async (_, remove) => {
		expect(mockCalls.alert).toHaveBeenCalledTimes(1);
		await remove(ring);
		await settle();
		await press('manageInRing.confirm');
		expect(ring.pubky()).toBeUndefined();
		expect(agreed()).toEqual([undefined]);
		expect(mockPhone.signer).toBe('bitkit');
		expect(shownTexts()).toHaveLength(1);
	});

	it('an approval goes on while the question is open', async () => {
		expect(mockCalls.alert).toHaveBeenCalledTimes(1);
		expect((await ring.approve()).isOk()).toBe(true);
		expect(mockCalls.approve).toHaveBeenCalledTimes(1);
		expect(agreed()).toEqual([undefined]);
		await press('manageInRing.later');
	});

	it('no secret key is kept while the question is open', async () => {
		const other = 'f'.repeat(64);
		mockPhone.keychain.set(KEY_ENTRY, other);
		await press('manageInRing.confirm');
		expect(mockCalls.takeOver.mock.calls.map(([secret]) => secret)).toEqual([SECRET, other]);
	});
});

describe('"Set up again" after the Dispatch lost the account', () => {
	const said = (): unknown[] => mockCalls.alert.mock.calls.map(([title]) => title);
	const reopen = async (): Promise<void> => {
		ring = await openRing();
		await ring.start();
	};
	beforeEach(async () => {
		await ring.manage();
		expectOwn(ring);
		mockPhone.isLost = true;
		mockPhone.unkept = ['shop.example'];
		await reopen();
		expect(ring.pubky()?.dispatchNotice).toBe('lost');
		expect(await ring.tell()).toBe(false);
	});

	it('says once which apps could not be kept', async () => {
		await ring.manage('start');
		expectOwn(ring);
		expect(await ring.tell()).toBe(true);
		expect(said()).toEqual(['manageInRing.reconnectTitle']);
		for (let starts = 0; starts < 2; starts++) {
			await reopen();
			expect(await ring.tell()).toBe(false);
		}
		expect(said()).toHaveLength(1);
		expect(shownTexts()).toEqual([]);
	});

	it.each<[string, () => Promise<void>]>([
		['after it was done', async () => {
			await ring.manage('start');
			closeRing();
		}],
		['while it was done', async () => {
			mockAt.sign = closeRing;
			ring.manage('start');
			await settle();
			mockAt = {};
		}],
	])('says so the next time when Ring was closed %s', async (_, close) => {
		await close();
		await reopen();
		expectOwn(ring);
		expect(await ring.tell()).toBe(true);
		await reopen();
		expect(await ring.tell()).toBe(false);
		expect(said()).toEqual(['manageInRing.reconnectTitle']);
	});

	it('says nothing while it failed, or when every app was kept', async () => {
		mockPhone.isOnline = false;
		await ring.manage('start');
		expect(ring.pubky()?.dispatchNotice).toBe('lost');
		expect(await ring.tell()).toBe(false);

		mockPhone.isOnline = true;
		mockPhone.unkept = [];
		await ring.manage('start');
		expectOwn(ring);
		expect(await ring.tell()).toBe(false);
		expect(said()).toEqual([]);
	});

	it('says nothing for a pubky that was deleted meanwhile', async () => {
		await ring.manage('start');
		await ring.remove();
		expect(await ring.tell()).toBe(false);
	});
});

describe('Ring is closed', () => {
	/** Close Ring at the step, and open it again. */
	const closeAt = async (step: Step): Promise<void> => {
		mockAt[step] = closeRing;
		ring.manage();
		await settle();
		mockAt = {};
		ring = await openRing();
	};

	it.each<Step>(['authenticate', 'read', 'save'])('before that is saved (%s): Bitkit goes on', async step => {
		await closeAt(step);
		await ring.start();
		expect(ring.pubky()?.sourceApp).toBe('to.bitkit');
		expect(mockPhone.signer).toBe('bitkit');
		expect(mockPhone.shared.size).toBe(0);
		expect(mockCalls.takeOver).not.toHaveBeenCalled();

		await ring.manage();
		expectOwn(ring);
	});

	it('before that is saved: the copy of the key goes with the pubky', async () => {
		await closeAt('save');
		expect(mockPhone.keychain.get(KEY_ENTRY)).toBe(SECRET);
		await ring.remove();
		await settle();
		expect(ring.pubky()).toBeUndefined();
		expect(mockPhone.keychain.has(KEY_ENTRY)).toBe(false);
	});

	it('before that is saved: the pubky stays until the copy of the key can be removed', async () => {
		await closeAt('save');
		const before = ring.pubky();
		mockPhone.isKeychainStuck = true;
		expect((await ring.remove()).isErr()).toBe(true);
		expect(ring.pubky()).toEqual(before);
		mockPhone.bitkits.clear();
		await ring.prune();
		expect(ring.pubky()).toEqual(before);
		expect(shownTexts()).toEqual([]);

		mockPhone.isKeychainStuck = false;
		await ring.prune();
		expect(ring.pubky()).toBeUndefined();
		expect(mockPhone.keychain.has(KEY_ENTRY)).toBe(false);
		expect(shownTexts()).toEqual(['sharedPubky.sourceLostDescription']);
	});

	it.each<Step>(['store', 'sign'])('after that is saved (%s): the next start goes on, also without Bitkit', async step => {
		await closeAt(step);
		expect(ring.pubky()?.sourceApp).toBeUndefined();
		expect(ring.pubky()?.dispatchNotice).toBe('takeover-failed');
		expect(mockPhone.signer).toBe('bitkit');
		mockPhone.bitkits.clear();
		await ring.prune();
		await ring.start();
		expectOwn(ring);
		expect(shownTexts()).toEqual([]);
	});
});

describe('Ring is closed after that is saved, and Bitkit manages the pubky again since', () => {
	it.each<[string, () => unknown]>([
		['at once', () => (mockAt.store = closeRing)],
		['while it takes the pubky over', () => (mockAt.sign = closeRing)],
		['while the phone is offline', () => (mockPhone.isOnline = false)],
	])('%s: Ring leaves it there until the user taps again', async (_, given) => {
		given();
		ring.manage();
		await settle();
		mockAt = {};
		mockPhone.isOnline = true;
		mockPhone.signer = 'bitkit again';
		mockCalls.takeOver.mockClear();
		for (let starts = 0; starts < 2; starts++) {
			ring = await openRing();
			await ring.start();
			expect(mockPhone.signer).toBe('bitkit again');
			expect(mockCalls.takeOver).not.toHaveBeenCalled();
			// The button on its page.
			expect(ring.pubky()?.dispatchNotice).toBe('other');
		}
		await ring.manage();
		expectOwn(ring);
	});
});

describe('Bitkit is removed from the phone', () => {
	it('before: the reference goes', async () => {
		mockPhone.bitkits.clear();
		await ring.manage();
		expectReference(ring);
		await ring.prune();
		expect(ring.pubky()).toBeUndefined();
		expect(shownTexts()).toEqual(['manageInRing.failed', 'sharedPubky.sourceLostDescription']);
	});

	it('after: the pubky stays, and Ring signs', async () => {
		await ring.manage();
		mockPhone.bitkits.clear();
		await ring.prune();
		ring = await openRing();
		await ring.start();
		await ring.prune();
		expectOwn(ring);
		expect(shownTexts()).toEqual([]);
	});

	it('meanwhile: a pubky that became Ring\'s own stays', async () => {
		const snapshot = ring.all();
		mockAt.sign = async () => {
			mockPhone.bitkits.clear();
			await ring.prune(snapshot);
		};
		await ring.manage();
		expectOwn(ring);
		expect(shownTexts()).toEqual([]);
	});

	it('meanwhile: the copy of the key goes with a reference that goes first', async () => {
		mockAt.save = () => {
			mockPhone.bitkits.clear();
			// Settles only after the key is saved.
			ring.prune();
			return settle();
		};
		await ring.manage();
		expect(ring.pubky()).toBeUndefined();
		expect(mockPhone.keychain.has(KEY_ENTRY)).toBe(false);
		expect(mockPhone.shared.size).toBe(0);
		expect(mockCalls.takeOver).not.toHaveBeenCalled();
	});
});

describe('the user imports the pubky with its recovery phrase', () => {
	it.each<[string, (at: OpenRing) => Promise<unknown>]>([
		[
			'Ring removes it because Bitkit is gone',
			at => {
				mockPhone.bitkits.clear();
				return at.prune();
			},
		],
		['the user removes it', at => at.remove()],
	])('while %s: it is there with its key and phrase', async (_, remove) => {
		let removal: Promise<unknown> | undefined;
		mockAt.save = () => {
			// It has to wait until the import is saved.
			removal = remove(ring);
			return settle();
		};
		expect((await ring.import()).isOk()).toBe(true);
		await removal;
		await settle();
		expect(ring.pubky()).toBeDefined();
		expect(ring.pubky()?.sourceApp).toBeUndefined();
		expect(mockPhone.keychain.get(KEY_ENTRY)).toBe(SECRET);
		expect(mockPhone.keychain.get(`pubky-mnemonic:${PUBKY}`)).toBe(PHRASE);
		expect(shownTexts()).toEqual([]);
	});

	it('and closes Ring at once: it is still there without Bitkit', async () => {
		expect((await ring.import()).isOk()).toBe(true);
		closeRing();
		mockPhone.bitkits.clear();
		ring = await openRing();
		await ring.prune();
		await ring.start();
		expect(ring.pubky()).toBeDefined();
		expect(ring.pubky()?.sourceApp).toBeUndefined();
		expect(mockPhone.keychain.get(KEY_ENTRY)).toBe(SECRET);
		expect(mockPhone.keychain.get(`pubky-mnemonic:${PUBKY}`)).toBe(PHRASE);
		expect(shownTexts()).toEqual([]);
	});

	it('while that cannot be saved: it is there all the same', async () => {
		mockAt.save = () => (mockPhone.storeFailures = 1);
		expect((await ring.import()).isOk()).toBe(true);
		expect(ring.pubky()?.sourceApp).toBeUndefined();
		expect(mockPhone.keychain.get(KEY_ENTRY)).toBe(SECRET);
		mockAt = {};
		await ring.save();
		expect(saved()).toBeDefined();
		expect(saved()?.sourceApp).toBeUndefined();
	});
});

describe.each<[string, (at: OpenRing) => Promise<unknown>]>([
	['the user removes the pubky', at => at.remove()],
	['the user wipes Ring', at => at.wipe()],
])('%s', (_, remove) => {
	it.each<Step>(['authenticate', 'read', 'save', 'store', 'sign'])('meanwhile (%s): Ring keeps nothing of it', async step => {
		const save = jest.fn();
		mockAt.save = save;
		mockAt[step] = () => {
			// No tap comes between saving the store and what follows at once.
			if (step === 'store') return setImmediate(() => remove(ring));
			// It can wait for the step that goes on.
			remove(ring);
			return settle();
		};
		await ring.manage();
		await settle();
		expect(ring.pubky()).toBeUndefined();
		await ring.save();
		expect(saved()).toBeUndefined();
		expect([...mockPhone.keychain.keys()].filter(key => key.includes(PUBKY) && !key.startsWith('dispatch-'))).toEqual([]);
		expect(mockPhone.shared.size).toBe(0);
		// Not even for a moment.
		if (step === 'authenticate' || step === 'read') expect(save).not.toHaveBeenCalled();
		// The take-over follows at once when it is saved, and what the Dispatch heard by then stays, as for every
		// pubky that is removed while Ring manages it.
		const isStarted = step === 'store' || step === 'sign';
		expect(mockCalls.takeOver).toHaveBeenCalledTimes(isStarted ? 1 : 0);
		expect(mockPhone.signer).toBe(isStarted ? 'ring' : 'bitkit');
	});
});
