import * as RNFS from '@dr.pogodin/react-native-fs';
import { AppState, type AppStateStatus } from 'react-native';
import {
	dispatchAppEnrolled,
	dispatchApproveRequest,
	dispatchEnrolledApps,
	dispatchInstallId,
	dispatchNameApp,
	dispatchRestore,
	dispatchResume,
	dispatchReviewRequest,
	dispatchRevokeApp,
	dispatchTakeOverSigning,
	generateSecretKey,
	get,
	type DispatchResumed,
	type DispatchResumedApproval,
} from '@synonymdev/react-native-pubky';
import { err, ok, type Result } from '@synonymdev/result';
import { isConsentSheetInFront } from '../src/utils/consentSheet';
import { readKeychainEntry, setKeychainValue } from '../src/utils/keychain';
import {
	allowRevokedApp,
	approveDispatchEnrollment,
	dispatchTurn,
	endedDispatchRuns,
	enrolledDispatchApps,
	isManagedHere,
	isDispatchEnrollmentUrl,
	watchInstallIds,
	forgetRevokedApp,
	holdMessages,
	holdWhileLeaving,
	isClockOff,
	isDispatchAppEnrolled,
	isRevocationKept,
	leftAtDispatch,
	isRingOutdated,
	isSignedElsewhere,
	isSignerBusy,
	knownDispatchApps,
	knowsAllApps,
	noteOutdatedShown,
	noteOutdatedTold,
	noteStopped,
	openDispatchStore,
	restoreDispatch,
	resumeDispatch,
	resumeDispatchIfDue,
	reviewDispatchEnrollment,
	revokeDispatchApp,
	settledRevocations,
	showResult,
	signedDispatchApps,
	signerNow,
	tellEnded,
	untoldReconnects,
	watchDispatchTurns,
	wipeDispatchStore,
	wipeStage,
	type DispatchEnrollmentReview,
	type EnrolledApps,
} from '../src/utils/dispatch';
import { needsManagementWarning } from '../src/utils/managementWarning';
import { listAuthorizedGrants } from '../src/utils/pubky';
import { listBitkitApps, listBitkitSignerIds } from '../src/utils/sharedPubky';
import { flushStore, getPubkyDataFromStore, setPubkyDataInStore } from '../src/utils/store-helpers';
import { showToast } from '../src/utils/toast';
import type { DispatchNotice, GrantInfo, ISetPubkyData, RevokedApp } from '../src/types/pubky';

jest.mock('@dr.pogodin/react-native-fs', () => ({
	__esModule: true,
	DocumentDirectoryPath: '/docs',
	LibraryDirectoryPath: '/library',
	exists: jest.fn(async () => true),
	moveFile: jest.fn(async () => undefined),
	unlink: jest.fn(async () => undefined),
}));
const mockText = (error: Error | string): string => (typeof error === 'string' ? error : error.message);
jest.mock('@synonymdev/react-native-pubky', () => ({
	dispatchAppEnrolled: jest.fn(),
	dispatchApproveRequest: jest.fn(),
	dispatchEnrolledApps: jest.fn(),
	dispatchInstallId: jest.fn(),
	dispatchRestore: jest.fn(),
	dispatchNameApp: jest.fn(),
	dispatchLabelHolder: (error: Error | string) => /label-taken: (.+)$/.exec(mockText(error))?.[1],
	dispatchPending: (error: Error | string) => /dispatch-pending\/([a-z-]+):/.exec(mockText(error))?.[1],
	dispatchRefusal: (error: Error | string) => /dispatch-refused\/([a-z-]+):/.exec(mockText(error))?.[1],
	dispatchResume: jest.fn(),
	dispatchReviewRequest: jest.fn(),
	dispatchRevokeApp: jest.fn(),
	dispatchTakeOverSigning: jest.fn(),
	generateSecretKey: jest.fn(),
	get: jest.fn(),
	isDispatchEnrollmentUrl: jest.fn(),
}));
jest.mock('../src/utils/consentSheet', () => ({ isConsentSheetInFront: jest.fn(() => false) }));
jest.mock('../src/utils/keychain', () => ({
	readKeychainEntry: jest.fn(),
	setKeychainValue: jest.fn(),
}));
jest.mock('../src/utils/pubky', () => ({ listAuthorizedGrants: jest.fn() }));
jest.mock('../src/utils/sharedPubky', () => ({
	listBitkitApps: jest.fn(async () => []),
	listBitkitSignerIds: jest.fn(async () => []),
}));
jest.mock('../src/utils/store-helpers', () => ({
	flushStore: jest.fn(async () => undefined),
	getDispatch: jest.fn(),
	getPubkyDataFromStore: jest.fn(),
	setPubkyDataInStore: jest.fn(),
}));
jest.mock('@synonymdev/react-native-toast', () => ({ showToast: jest.fn() }));
jest.mock('../src/utils/toast', () => {
	const toast = jest.requireActual('../src/utils/toast.ts');
	return { ...toast, showToast: jest.fn(toast.showToast) };
});
jest.mock('../src/i18n', () => ({
	__esModule: true,
	default: { t: (key: string, options?: object) => (options ? key + ' ' + JSON.stringify(options) : key) },
}));

const readEntry = readKeychainEntry as jest.Mock;
const setValue = setKeychainValue as jest.Mock;
const review = dispatchReviewRequest as jest.Mock;
const random = generateSecretKey as jest.Mock;
const approve = dispatchApproveRequest as jest.Mock;
const resume = dispatchResume as jest.Mock;
const installId = dispatchInstallId as jest.Mock;
const restore = dispatchRestore as jest.Mock;
const takeOverSigning = dispatchTakeOverSigning as jest.Mock;
const enrolled = dispatchAppEnrolled as jest.Mock;
const revoke = dispatchRevokeApp as jest.Mock;
/** What a run answers: why its work isn't done, if so, and what became of the approvals that were kept. */
const ran = (due: string | null = null, ...approvals: DispatchResumedApproval[]): Result<DispatchResumed> =>
	ok({ approvals, due });
const approvalThat = (
	outcome: DispatchResumedApproval['outcome'],
	error: string | null,
	clientId: string,
	// Each app has its own, also when several have the same client ID.
	appId = `id of ${clientId}`,
): DispatchResumedApproval => ({ appId, clientId, outcome, error });
/** One that ended. Without an `error` its hour was over, or `due` says why. */
const dropped = (error: string | null = null, clientId = 'to.bitkit', appId?: string): DispatchResumedApproval =>
	approvalThat('dropped', error, clientId, appId);
// What Ring has stored for the pubky.
let pubkyData: ISetPubkyData | undefined;

beforeEach(() => {
	AppState.currentState = 'active';
	jest.clearAllMocks();
	// Only how long a message stays, and how long Ring waits for a record.
	jest.useFakeTimers({ doNotFake: ['Date', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate'] });
	jest.mocked(RNFS.exists).mockResolvedValue(false);
	review.mockResolvedValue(ok({ enrolled: true }));
	installId.mockResolvedValue(ok(undefined));
	jest.mocked(listAuthorizedGrants).mockResolvedValue(err('offline'));
	restore.mockResolvedValue(ok({ state: 'none', reconnect: [] }));
	pubkyData = {};
	(getPubkyDataFromStore as jest.Mock).mockImplementation(() => pubkyData);
	(setPubkyDataInStore as jest.Mock).mockImplementation((_, data) => {
		if (pubkyData) pubkyData = { ...pubkyData, ...data };
	});
	setValue.mockImplementation(async ({ value }: { value: string }) => ok(value));
	random.mockResolvedValue(ok({ secret_key: 'b'.repeat(64), public_key: 'pk', uri: 'pubky://pk' }));
});

afterEach(() => {
	// Else a message of this test holds those of the next.
	jest.runAllTimers();
	jest.useRealTimers();
});

/** Tell those that listen what `enter` makes the state of the app. */
const trackAppState = () => {
	const { currentState, addEventListener } = AppState;
	const listeners = new Set<(state: AppStateStatus) => void>();
	AppState.addEventListener = (_type, listener) => {
		listeners.add(listener as (state: AppStateStatus) => void);
		return { remove: () => listeners.delete(listener as (state: AppStateStatus) => void) } as never;
	};
	const enter = (state: AppStateStatus): void => {
		AppState.currentState = state;
		[...listeners].forEach(listener => listener(state));
	};
	const restoreAppState = (): void => {
		Object.assign(AppState, { currentState, addEventListener });
	};
	return { enter, listeners, restoreAppState };
};

const shownTexts = (): string[] => jest.mocked(showToast).mock.calls.map(([toast]) => toast.description);

it('opens the store with the saved key', async () => {
	readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });

	await reviewDispatchEnrollment('pubkyauth://x', 'pk');

	expect(review).toHaveBeenCalledWith('pubkyauth://x', 'pk', expect.stringMatching(/dispatch-signer$/), 'a'.repeat(64));
	// Only records a wipe set aside may go, never these.
	expect(RNFS.unlink).not.toHaveBeenCalledWith(expect.stringMatching(/signer$/));
	expect(setValue).not.toHaveBeenCalled();
});

it('reviews without a key, and makes none, on a device that never approved', async () => {
	readEntry.mockResolvedValue({ status: 'not_found' });
	jest.mocked(RNFS.exists).mockResolvedValue(false);

	await reviewDispatchEnrollment('pubkyauth://x', 'pk');

	expect(review).toHaveBeenCalledWith('pubkyauth://x', 'pk', expect.stringMatching(/dispatch-signer$/), '');
	expect(random).not.toHaveBeenCalled();
	expect(setValue).not.toHaveBeenCalled();
	// Only records a wipe set aside may go, never these.
	expect(RNFS.unlink).not.toHaveBeenCalledWith(expect.stringMatching(/signer$/));
});

it('never reads records whose key is missing as none', async () => {
	readEntry.mockResolvedValue({ status: 'not_found' });
	jest.mocked(RNFS.exists).mockResolvedValue(true);

	const reviewed = await reviewDispatchEnrollment('pubkyauth://x', 'pk');
	const enrolledApp = await isDispatchAppEnrolled('app', 'pk');

	expect(!reviewed.isOk() && reviewed.error.message).toBe('auth.dispatchRefused.any');
	expect(!enrolledApp.isOk() && enrolledApp.error.message).toBe('auth.dispatchRefused.any');
	expect(review).not.toHaveBeenCalled();
	// Only records a wipe set aside may go, never these.
	expect(RNFS.unlink).not.toHaveBeenCalledWith(expect.stringMatching(/signer$/));
});

it('keeps records whose key is missing instead of starting afresh', async () => {
	readEntry.mockResolvedValue({ status: 'not_found' });
	jest.mocked(RNFS.exists).mockResolvedValue(true);

	const store = await openDispatchStore('pk', 'secret');

	expect(!store.isOk() && store.error.message).toBe('auth.dispatchRefused.any');
	// Only records a wipe set aside may go, never these.
	expect(RNFS.unlink).not.toHaveBeenCalledWith(expect.stringMatching(/signer$/));
	expect(random).not.toHaveBeenCalled();
	expect(setValue).not.toHaveBeenCalled();
});

it('starts a fresh store at the first approval when no key is saved', async () => {
	readEntry.mockResolvedValue({ status: 'not_found' });
	jest.mocked(RNFS.exists).mockResolvedValue(false);

	const store = await openDispatchStore('pk', 'secret');

	// Only records a wipe set aside may go, never these.
	expect(RNFS.unlink).not.toHaveBeenCalledWith(expect.stringMatching(/signer$/));
	expect(setValue).toHaveBeenCalledWith({ key: 'dispatch-signer-store-key', value: 'b'.repeat(64) });
	expect(store.isOk() && store.value.key).toBe('b'.repeat(64));
});

it('keeps the store when the keychain read fails', async () => {
	readEntry.mockResolvedValue({ status: 'error', locked: true, error: new Error('locked') });

	const res = await reviewDispatchEnrollment('pubkyauth://x', 'pk');

	expect(res.isErr()).toBe(true);
	// Only records a wipe set aside may go, never these.
	expect(RNFS.unlink).not.toHaveBeenCalledWith(expect.stringMatching(/signer$/));
	expect(random).not.toHaveBeenCalled();
	expect(review).not.toHaveBeenCalled();
});

it('makes one key for first calls made together', async () => {
	jest.mocked(RNFS.exists).mockResolvedValue(false);
	let saved: string | undefined;
	readEntry.mockImplementation(async () => (saved ? { status: 'found', value: saved } : { status: 'not_found' }));
	setValue.mockImplementation(async ({ value }: { value: string }) => {
		saved = value;
		return ok(value);
	});

	const [first, second] = await Promise.all([openDispatchStore('pk', 'secret'), openDispatchStore('pk', 'secret')]);

	expect(random).toHaveBeenCalledTimes(1);
	expect(first.isOk() && second.isOk() && second.value.key).toBe('b'.repeat(64));
});

it('reviews with the pubky in z-base-32 and approves with the saved key', async () => {
	readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
	approve.mockResolvedValue(ok(undefined));

	await reviewDispatchEnrollment('pubkyauth://x', 'pk:abc');
	const store = await openDispatchStore('pk', 'secret');
	const shown = { renews: false, dispatchOrigin: 'https://dispatch.example' } as DispatchEnrollmentReview;
	const approved = await approveDispatchEnrollment('pubkyauth://x', 'pk', 'secret', store.isOk() ? store.value : never(), shown);

	expect(review).toHaveBeenCalledWith('pubkyauth://x', 'abc', expect.any(String), 'a'.repeat(64));
	expect(approve).toHaveBeenCalledWith('pubkyauth://x', 'secret', expect.any(String), 'a'.repeat(64), shown);
	expect(approved.isOk()).toBe(true);
});

it('resumes kept approvals with the saved store', async () => {
	readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
	resume.mockResolvedValue(ran());

	const res = await resumeDispatch('pk', 'secret');

	expect(res.isOk() && res.value).toBe(true);
	expect(resume).toHaveBeenCalledWith('secret', expect.any(String), 'a'.repeat(64));
	expect(setValue).not.toHaveBeenCalled();
});

it('resumes nothing and makes no key on a device that never enrolled', async () => {
	readEntry.mockResolvedValue({ status: 'not_found' });

	const res = await resumeDispatch('pk', 'secret');

	expect(res.isOk() && res.value).toBe(true);
	expect(random).not.toHaveBeenCalled();
	expect(setValue).not.toHaveBeenCalled();
	expect(resume).not.toHaveBeenCalled();
});


const never = (): never => {
	throw new Error('no store');
};

it.each([
	{ native: 'dispatch-refused/other-pubky: x', text: 'auth.dispatchRefused.other-pubky' },
	{ native: 'dispatch-refused/first-account-present: x', text: 'auth.dispatchRefused.other-signer' },
	{ native: 'dispatch-refused/other-signer: x', text: 'auth.dispatchRefused.other-signer' },
	{ native: 'dispatch-refused/first-enrollment-changed: x', text: 'auth.dispatchRefused.other-signer' },
	// Names the connected shop, for the user only.
	{
		native: 'dispatch-refused/label-taken: shop\u202e.example',
		text: `auth.dispatchRefused.label-taken ${JSON.stringify({ app: 'shop\\u{202E}.example' })}`,
		appText: 'auth.dispatchRefused.label-taken-unknown',
	},
	{ native: 'dispatch-refused/label-taken: ', text: 'auth.dispatchRefused.label-taken-unknown' },
	{
		native: 'dispatch-refused/label-taken: dispatch-app:yyyyyyyyyyyyyyyyyyyyyyyyyy',
		text: 'auth.dispatchRefused.label-taken-unknown',
	},
	{ native: 'dispatch-refused/update-required: x', text: 'auth.dispatchRefused.update-required' },
	{ native: 'dispatch-refused/account-lost: x', text: 'auth.dispatchRefused.account-lost' },
	{ native: 'dispatch-refused/restore: x', text: 'auth.dispatchRefused.restore' },
	// Nothing the user can do about these: one text. The code still tells the app which it was.
	{ native: 'dispatch-refused/signature: x', text: 'auth.dispatchRefused.any' },
	{ native: 'dispatch-pending/clock: x', text: 'auth.dispatchPending.clock' },
	{ native: 'dispatch-pending/unconfirmed: x', text: 'auth.dispatchPending.unconfirmed' },
])('keeps the code of $native for the app and the text for the user', async ({ native, text, appText = text }) => {
	approve.mockResolvedValue(err(new Error(native)));

	const res = await approveDispatchEnrollment('pubkyauth://x', 'pk', 'secret', { dir: '/d', key: 'k' }, {} as DispatchEnrollmentReview);

	expect(res.isErr() && res.error).toMatchObject({ code: native.split(':')[0], message: text, appMessage: appText });
});

it.each([
	['which Ring tries again', undefined, 'auth.dispatchPending.retry'],
	// Its runs wait until this Ring manages the pubky.
	['which Ring leaves alone while another one manages the pubky', 'other', 'auth.dispatchNotReady'],
] as const)('says of an approval that is kept %s', async (_, dispatchNotice, text) => {
	pubkyData = { dispatchNotice };
	approve.mockResolvedValue(err(new Error('dispatch-pending/retry: offline')));
	const store = { dir: '/d', key: 'k' };
	const res = await approveDispatchEnrollment('pubkyauth://x', 'pk', 'secret', store, {} as DispatchEnrollmentReview);
	expect(res.isErr() && res.error).toMatchObject({ code: 'dispatch-pending/retry', message: text, appMessage: text });
});

it.each([
	['it signed for', {}, true],
	['whose new signer ID it has yet to confirm', { dispatchNotice: 'retry' }, true],
	['whose signer it has yet to set up with the right clock', { dispatchNotice: 'clock' }, true],
	['whose signer it couldn\u2019t set up', { dispatchNotice: 'failed' }, true],
	['another one manages', { dispatchNotice: 'other' }, false],
	['another one may manage, to be asked again', { dispatchNotice: 'other', dispatchNoticeUnchecked: true }, true],
	['another one may manage by its record', { dispatchNotice: 'other', dispatchNoticeUnsure: true }, true],
	['whose take-over is open', { dispatchNotice: 'takeover-failed' }, true],
	['whose account is lost', { dispatchNotice: 'lost' }, true],
	['another app owns', { sourceApp: 'to.bitkit' }, false],
] as const)('says whether this Ring manages a pubky %s', async (_, data: ISetPubkyData, isHere) => {
	pubkyData = data;
	readEntry.mockResolvedValue({ status: 'found', value: 'cd'.repeat(16) });
	expect(await isManagedHere('pk:abc')).toBe(isHere);
});

it.each([
	['another one manages it', { dispatchNotice: 'other' }],
	['its take-over is open', { dispatchNotice: 'takeover-failed' }],
	['another app owns it', { sourceApp: 'to.bitkit' }],
] as const)('reads no keychain entry to tell who manages a pubky when %s', async (_, data: ISetPubkyData) => {
	pubkyData = data;
	await isManagedHere('pk:abc');
	expect(readEntry).not.toHaveBeenCalled();
});

describe('the warning of a request to write the files Ring manages a pubky with', () => {
	const signin = (path: string, permission = 'w'): Parameters<typeof needsManagementWarning>[2] => ({
		kind: 'signin_grant',
		capabilities: [
			{ path: '/pub/pubky.app/', permission: 'rw' },
			{ path, permission },
		],
	});
	const found = { status: 'found', value: 'cd'.repeat(16) };

	it.each([
		['is one this Ring signed for', found, true],
		['is one this Ring never signed for', { status: 'not_found' }, false],
		// Ring can't rule out that it manages the pubky.
		['can\u2019t be told from the keychain', { status: 'error' }, true],
	])('is up to whether the pubky %s', async (_, entry, warns) => {
		readEntry.mockResolvedValue(entry);
		expect(await needsManagementWarning('pk:abc', 'pubkyauth://x', signin('/priv/'))).toBe(warns);
		expect(readEntry).toHaveBeenCalledWith({ key: 'dispatch-install-id:abc' });
	});

	it.each<ISetPubkyData>([
		{ dispatchNotice: 'retry' },
		{ dispatchNotice: 'clock' },
		{ dispatchNotice: 'failed' },
		{ dispatchNotice: 'other', dispatchNoticeUnchecked: true },
	])(
		'can\u2019t tell of a pubky without a signer ID while the next run asks again (%j), and shows',
		async noted => {
			readEntry.mockResolvedValue({ status: 'not_found' });
			pubkyData = noted;
			expect(await isManagedHere('pk:abc')).toBeUndefined();
			expect(await needsManagementWarning('pk:abc', 'pubkyauth://x', signin('/priv/'))).toBe(true);
		},
	);

	it('shows when the read throws', async () => {
		readEntry.mockRejectedValue(new Error('locked'));
		expect(await needsManagementWarning('pk:abc', 'pubkyauth://x', signin('/pub/'))).toBe(true);
	});

	it('goes by the request\u2019s paths, and reads nothing for others', async () => {
		readEntry.mockResolvedValue(found);
		expect(await needsManagementWarning('pk:abc', 'pubkyauth://x', signin('/pub/pubky-dispatch-x/'))).toBe(false);
		expect(readEntry).not.toHaveBeenCalled();
	});

	it.each(['r', 'e', 're'])('is not for a request with %s access alone, which reads nothing', async permission => {
		readEntry.mockResolvedValue(found);
		expect(await needsManagementWarning('pk:abc', 'pubkyauth://x', signin('/priv/', permission))).toBe(false);
		expect(readEntry).not.toHaveBeenCalled();
	});

	it('is not for a Dispatch enrollment, which reads nothing', async () => {
		jest.mocked(isDispatchEnrollmentUrl).mockReturnValue(true);
		readEntry.mockResolvedValue(found);
		expect(await needsManagementWarning('pk:abc', 'pubkyauth://x', signin('/pub/'))).toBe(false);
		expect(readEntry).not.toHaveBeenCalled();
		// A parent grant is none, whatever its URL carries.
		const parent = { ...signin('/pub/'), kind: 'parent_grant' as const };
		expect(await needsManagementWarning('pk:abc', 'pubkyauth://x', parent)).toBe(true);
		jest.mocked(isDispatchEnrollmentUrl).mockReset();
	});
});

it.each([
	['not_found', false],
	['error', undefined],
])('manages a pubky without a signer ID to read (%s) only while a take-over is open', async (status, without) => {
	readEntry.mockResolvedValue({ status });
	expect(await isManagedHere('pk:abc')).toBe(without);
	pubkyData = { dispatchNotice: 'takeover-failed' };
	expect(await isManagedHere('pk:abc')).toBe(true);
	pubkyData = { dispatchNotice: 'takeover-failed', sourceApp: 'to.bitkit' };
	expect(await isManagedHere('pk:abc')).toBe(false);
	pubkyData = { sourceApp: 'to.bitkit' };
	expect(await isManagedHere('pk:abc')).toBe(false);
});

it('lists the enrolled apps with the saved key, and none without one', async () => {
	const list = jest.mocked(dispatchEnrolledApps).mockResolvedValue(ok(['shop.example']));
	readEntry.mockResolvedValue({ status: 'not_found' });
	expect(await enrolledDispatchApps('pk:abc')).toEqual({ apps: [], isComplete: true });
	expect(list).not.toHaveBeenCalled();

	readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
	expect(await enrolledDispatchApps('pk:abc')).toEqual({ apps: ['shop.example'], isComplete: true });
	expect(list).toHaveBeenCalledWith('abc', expect.any(String), 'a'.repeat(64));
});

describe('the signer ID of this install', () => {
	const id = 'cd'.repeat(16);
	const saved = { key: 'dispatch-install-id:abc', value: id };
	const store = { dir: '/d', key: 'k' };
	// The key storage of this device, by entry.
	const entries = new Map<string, string>();
	beforeEach(() => {
		entries.clear();
		entries.set('dispatch-signer-store-key', 'k');
		readEntry.mockImplementation(async ({ key }: { key: string }) =>
			entries.has(key) ? { status: 'found', value: entries.get(key) } : { status: 'not_found' },
		);
		setValue.mockImplementation(async ({ key, value }: { key: string; value: string }) => {
			entries.set(key, value);
			return ok(value);
		});
		installId.mockResolvedValue(ok(id));
	});

	it.each([
		['approved', ok(undefined)],
		['kept for later', err(new Error('dispatch-pending/retry: offline'))],
	])('is kept per pubky once an enrollment is %s', async (_, result) => {
		approve.mockResolvedValue(result);
		await approveDispatchEnrollment('pubkyauth://x', 'pk:abc', 'secret', store, {} as DispatchEnrollmentReview);
		expect(installId).toHaveBeenCalledWith('secret', '/d', 'k');
		expect(setValue).toHaveBeenCalledWith(saved);
	});

	it('tells who watches once a new one was saved, and only then', async () => {
		resume.mockResolvedValue(ran());
		const onSaved = jest.fn();
		const stop = watchInstallIds(onSaved);
		setValue.mockResolvedValueOnce(err('locked'));
		await resumeDispatch('pk:abc', 'secret');
		expect(onSaved).not.toHaveBeenCalled();
		await resumeDispatch('pk:abc', 'secret');
		expect(onSaved).toHaveBeenCalledTimes(1);
		// Saved already: nothing changed.
		await resumeDispatch('pk:abc', 'secret');
		expect(onSaved).toHaveBeenCalledTimes(1);

		stop();
		entries.delete(saved.key);
		await resumeDispatch('pk:abc', 'secret');
		expect(setValue).toHaveBeenCalledTimes(3);
		expect(onSaved).toHaveBeenCalledTimes(1);
	});

	it('is kept at a resume when it could not be saved before, and written once', async () => {
		resume.mockResolvedValue(ran());
		setValue.mockResolvedValueOnce(err('locked'));
		for (let round = 0; round < 3; round++) {
			const resumed = await resumeDispatch('pk:abc', 'secret');
			expect(resumed.isOk() && resumed.value).toBe(true);
		}
		expect(setValue.mock.calls).toEqual([[saved], [saved]]);
	});

	it.each([
		['other-signer', id],
		['first-enrollment-changed', id],
		// Native names none then: this install signed nothing.
		['first-account-present', undefined],
	])(
		'stays the one kept from before after %s: the one made since signed nothing',
		async (refusal, now) => {
			const before = 'ab'.repeat(16);
			entries.set(saved.key, before);
			installId.mockResolvedValue(ok(now));
			pubkyData = { dispatchReconnect: ['app'] };
			approve.mockResolvedValue(err(new Error(`dispatch-refused/${refusal}: x`)));
			const res = await approveDispatchEnrollment('pubkyauth://x', 'pk:abc', 'secret', store, {} as DispatchEnrollmentReview);
			expect(res.isErr() && res.error).toMatchObject({
				code: `dispatch-refused/${refusal}`,
				message: 'auth.dispatchRefused.other-signer',
			});
			expect(entries.get(saved.key)).toBe(before);
			expect(pubkyData).toEqual({ dispatchNotice: 'other', dispatchReconnect: undefined });

			// Before the next approval, Ring finds out whether that one managed the pubky.
			if (!now) restore.mockResolvedValueOnce(ok({ state: 'signing', reconnect: [] }));
			expect((await openDispatchStore('pk:abc', 'secret')).isOk()).toBe(true);
			expect(restore.mock.calls).toEqual(now ? [] : [['secret', expect.any(String), 'k', before, undefined, false]]);
		},
	);

	it.each([
		['revoked', ok(true)],
		['kept for later', err<boolean>(new Error('dispatch-pending/retry: offline'))],
		['refused', err<boolean>(new Error('dispatch-refused/restore: records'))],
	])('is kept also once a revocation is %s: it can have finished a restore', async (_, answer) => {
		revoke.mockResolvedValueOnce(answer);
		await revokeDispatchApp('shop.example', 'pk:abc', 'secret');
		await dispatchTurn('pk:abc');
		expect(setValue.mock.calls).toEqual([[saved]]);
	});

	it.each([
		['a restore', undefined, 'dispatch-pending/retry: offline'],
		['a restore', undefined, 'dispatch-refused/restore: records'],
		['a take-over', 'takeOver' as const, 'dispatch-pending/retry: offline'],
		['a take-over', 'takeOver' as const, 'dispatch-refused/restore: records'],
	])('is kept also after %s that failed: it can be a new one', async (_, request, failure) => {
		(request ? takeOverSigning : restore).mockResolvedValueOnce(err(new Error(failure)));
		expect((await restoreDispatch('pk:abc', 'secret', request)).isErr()).toBe(true);
		expect(setValue.mock.calls).toEqual([[saved]]);
	});

	describe('with another one kept from before', () => {
		const before = 'ab'.repeat(16);
		const offline = err<never>(new Error('dispatch-pending/retry: offline'));
		const signing = ok({ state: 'signing', reconnect: [] });
		const approveApp = (): Promise<Result<string>> =>
			approveDispatchEnrollment('pubkyauth://x', 'pk:abc', 'secret', store, {} as DispatchEnrollmentReview);
		const calls = {
			approval: approveApp,
			restore: () => restoreDispatch('pk:abc', 'secret'),
			'take-over': () => restoreDispatch('pk:abc', 'secret', 'takeOver'),
			resume: () => resumeDispatch('pk:abc', 'secret'),
			revocation: () => revokeDispatchApp('shop.example', 'pk:abc', 'secret'),
		};
		const askedFor = (): string[] => restore.mock.calls.map(call => call[3]);
		beforeEach(() => {
			entries.set(saved.key, before);
		});

		it.each([
			['approval', approve, ok('done')],
			['restore', restore, signing],
			['take-over', takeOverSigning, signing],
			['resume', resume, ran()],
			// The signer's own work is done all the same.
			['resume', resume, ran(null, approvalThat('pending', 'dispatch-pending/retry: offline', 'app'))],
			['resume', resume, ran(null, dropped('dispatch-refused/label-taken: app'))],
			['revocation', revoke, ok(true)],
		] as const)('is replaced once a call went through: %s', async (name, native, answer) => {
			native.mockResolvedValueOnce(answer);
			await calls[name]();
			await dispatchTurn('pk:abc');
			expect(entries.get(saved.key)).toBe(id);
		});

		it.each([
			['approval', approve, offline],
			['restore', restore, offline],
			['restore', restore, ok({ state: 'other', reconnect: [] })],
			['restore', restore, ok({ state: 'confirm', reconnect: [], lost: ['app'], survey: 's' })],
			['restore', restore, ok({ state: 'none', reconnect: [] })],
			['take-over', takeOverSigning, offline],
			['resume', resume, offline],
			['resume', resume, ran('dispatch-pending/retry: offline')],
			['resume', resume, ran('dispatch-refused/other-signer: x')],
			['revocation', revoke, offline],
			['revocation', revoke, ok(false)],
		] as const)('is not replaced after a call that did not: %s', async (name, native, answer) => {
			native.mockResolvedValueOnce(answer);
			await calls[name]();
			await dispatchTurn('pk:abc');
			expect(entries.get(saved.key)).toBe(before);
		});

		it('is replaced by the run after a busy revocation', async () => {
			let free: (answer: Result<string>) => void = () => undefined;
			approve.mockReturnValueOnce(new Promise(resolve => (free = resolve)));
			const approval = approveApp();
			await new Promise(resolve => setImmediate(resolve));
			revoke.mockResolvedValueOnce(offline);
			resume.mockResolvedValueOnce(ran());
			enrolled.mockResolvedValue(ok(false));
			jest.mocked(dispatchEnrolledApps).mockResolvedValue(ok([]));
			const revocation = calls.revocation();
			await new Promise(resolve => setImmediate(resolve));
			free(offline);
			await Promise.all([approval, revocation]);
			await dispatchTurn('pk:abc');
			expect(resume).toHaveBeenCalledTimes(1);
			expect(entries.get(saved.key)).toBe(id);
		});

		it.each([
			'dispatch-pending/retry: offline',
			'dispatch-refused/label-taken: app',
		])('is replaced by the next run when an approval first finished a restore and then failed: %s', async failure => {
			approve.mockResolvedValueOnce(err(new Error(failure)));
			await approveApp();
			expect(entries.get(saved.key)).toBe(before);
			resume.mockResolvedValueOnce(ran());
			await calls.resume();
			expect(entries.get(saved.key)).toBe(id);
		});

		describe('stays what the next run asks for, until the new one is kept,', () => {
			const locked = err<never>(new Error('keychain locked'));
			it.each<[string, () => void]>([
				['read', () => installId.mockResolvedValueOnce(locked)],
				['saved', () => setValue.mockResolvedValueOnce(locked)],
			])('when that could not be %s at first', async (_, fail) => {
				for (const request of [undefined, 'takeOver'] as const) {
					entries.set(saved.key, before);
					pubkyData = {};
					restore.mockClear();
					(request ? takeOverSigning : restore).mockResolvedValueOnce(
						ok({ state: 'signing', reconnect: ['app'] }),
					);
					fail();
					expect((await restoreDispatch('pk:abc', 'secret', request)).isOk()).toBe(true);
					expect(entries.get(saved.key)).toBe(before);
					expect(pubkyData).toEqual({ dispatchNotice: 'retry', dispatchReconnect: ['app'] });

					restore.mockClear().mockResolvedValueOnce(signing);
					resume.mockResolvedValueOnce(ran());
					expect((await calls.resume()).isOk()).toBe(true);
					expect(askedFor()).toEqual([before]);
					expect(entries.get(saved.key)).toBe(id);
					expect(pubkyData).toEqual({ dispatchNotice: undefined, dispatchReconnect: ['app'] });
				}
			});

			it('also after a run that finished a take-over', async () => {
				pubkyData = { dispatchNotice: 'other' };
				resume.mockResolvedValueOnce(ran());
				restore.mockResolvedValueOnce(ok({ state: 'signing', reconnect: ['app'] }));
				installId.mockResolvedValueOnce(ok(id)).mockResolvedValue(locked);
				await calls.resume();
				expect(entries.get(saved.key)).toBe(before);
				expect(pubkyData).toEqual({ dispatchNotice: 'retry', dispatchReconnect: ['app'] });
			});

			it('but not for a pubky without an account', async () => {
				installId.mockResolvedValue(locked);
				restore.mockResolvedValueOnce(ok({ state: 'none', reconnect: [] }));
				expect((await calls.restore()).isOk()).toBe(true);
				expect(pubkyData?.dispatchNotice).toBeUndefined();
			});
		});

		it('stays until the new signer signed, when native gives no ID before that', async () => {
			installId.mockResolvedValue(ok(undefined));
			approve.mockResolvedValueOnce(offline);
			await approveApp();
			resume.mockResolvedValueOnce(ran());
			await calls.resume();
			revoke.mockResolvedValueOnce(ok(true));
			await calls.revocation();
			await dispatchTurn('pk:abc');
			expect(entries.get(saved.key)).toBe(before);
			installId.mockResolvedValue(ok(id));
			approve.mockResolvedValueOnce(ok('done'));
			await approveApp();
			expect(entries.get(saved.key)).toBe(id);
		});

		it('is not replaced either while it cannot be read', async () => {
			readEntry.mockResolvedValue({ status: 'error' });
			approve.mockResolvedValueOnce(offline);
			await approveApp();
			expect(setValue).not.toHaveBeenCalled();
		});

		it('is what a restore asks for after a reinstall and an approval that failed', async () => {
			installId.mockResolvedValueOnce(ok(undefined));
			expect((await openDispatchStore('pk:abc', 'secret')).isOk()).toBe(true);
			approve.mockResolvedValueOnce(offline);
			await approveApp();
			restore.mockResolvedValueOnce(signing);
			expect((await restoreDispatch('pk:abc', 'secret')).isOk()).toBe(true);
			expect(askedFor()).toEqual([before, before]);
			expect(entries.get(saved.key)).toBe(id);
		});

		it('is what the next start asks for when a restore was cut off, which undoes that one', async () => {
			restore.mockResolvedValueOnce(offline).mockResolvedValueOnce(signing);
			await restoreDispatch('pk:abc', 'secret');
			resume.mockResolvedValueOnce(ran());
			await resumeDispatch('pk:abc', 'secret');
			expect(askedFor()).toEqual([before, before]);
			expect(entries.get(saved.key)).toBe(id);
		});

		it('is replaced at the next run that goes through when a take-over had, although it failed twice', async () => {
			takeOverSigning.mockResolvedValueOnce(offline);
			restore.mockResolvedValueOnce(offline);
			await restoreDispatch('pk:abc', 'secret', 'takeOver');
			await resumeDispatch('pk:abc', 'secret');
			expect(entries.get(saved.key)).toBe(before);
			resume.mockResolvedValueOnce(ran());
			restore.mockResolvedValueOnce(signing);
			await resumeDispatch('pk:abc', 'secret');
			expect(entries.get(saved.key)).toBe(id);
		});
	});

	it('is of a signer that stays when only a newer Ring can read it', async () => {
		const newer = err<never>(new Error('dispatch-refused/update-required: x'));
		for (const call of [installId, restore, takeOverSigning, approve, resume, revoke]) call.mockResolvedValue(newer);
		jest.mocked(RNFS.exists).mockResolvedValue(true);
		const opened = await openDispatchStore('pk:abc', 'secret');
		expect(opened.isOk() && opened.value.key).toBe('k');
		await approveDispatchEnrollment('pubkyauth://x', 'pk:abc', 'secret', store, {} as DispatchEnrollmentReview);
		await restoreDispatch('pk:abc', 'secret');
		await resumeDispatch('pk:abc', 'secret');
		await revokeDispatchApp('shop.example', 'pk:abc', 'secret');
		await restoreDispatch('pk:abc', 'secret', 'takeOver');
		expect(random).not.toHaveBeenCalled();
		expect(setValue).not.toHaveBeenCalled();
		expect(RNFS.moveFile).not.toHaveBeenCalled();
		expect(RNFS.unlink).not.toHaveBeenCalledWith(expect.stringMatching(/signer$/));
	});

	describe('names the apps to connect again although Ring was closed', () => {
		const settle = (): Promise<unknown> => new Promise(resolve => setImmediate(resolve));
		const named = ok({ state: 'signing' as const, reconnect: ['app'] });
		/** Ring as it was saved last, after a start: other pubky, as nothing of the calls before is left. */
		let onDisk: ISetPubkyData | undefined;
		const startAgain = async (): Promise<void> => {
			pubkyData = onDisk;
			await resumeDispatchIfDue('pk:started', async () => ok('secret'));
			await resumeDispatch('pk:started', 'secret');
		};
		beforeEach(() => {
			onDisk = {};
			jest.mocked(flushStore).mockImplementation(async () => {
				onDisk = pubkyData;
			});
			// Native finished it meanwhile, and says so only when asked.
			resume.mockResolvedValue(ran());
			restore.mockReset().mockResolvedValue(named);
			takeOverSigning.mockReset().mockResolvedValue(named);
		});
		afterEach(() => {
			jest.mocked(flushStore).mockImplementation(async () => undefined);
			restore.mockReset();
			takeOverSigning.mockReset();
		});

		it.each([
			['a sign-in', undefined, restore],
			['"Manage this pubky in Ring"', 'takeOver' as const, takeOverSigning],
		])('during %s', async (_, request, native) => {
			const closed = Promise.withResolvers<typeof named>();
			native.mockReturnValueOnce(closed.promise);
			const restored = restoreDispatch('pk:closed', 'secret', request);
			await settle();
			await startAgain();
			const found = pubkyData;
			// Not left open for the tests after this one.
			closed.resolve(named);
			await restored;
			expect(native).toHaveBeenCalled();
			expect(restore.mock.calls.length + takeOverSigning.mock.calls.length).toBe(2);
			expect(found).toEqual({ dispatchNotice: undefined, dispatchReconnect: ['app'] });
		});

		it('before what it found was saved', async () => {
			await restoreDispatch('pk:closed', 'secret');
			await startAgain();
			expect(restore).toHaveBeenCalledTimes(2);
			expect(pubkyData?.dispatchReconnect).toEqual(['app']);
		});

		it('never with the note gone and the names missing', async () => {
			const seen: (ISetPubkyData | undefined)[] = [];
			jest.mocked(setPubkyDataInStore).mockImplementation((_, data) => {
				pubkyData = { ...pubkyData, ...data };
				seen.push(pubkyData);
			});
			await restoreDispatch('pk:closed', 'secret');
			expect(seen.map(data => [data?.dispatchNotice, data?.dispatchReconnect])).toEqual([
				['retry', undefined],
				[undefined, ['app']],
			]);
		});

		it.each(['retry', 'clock', 'failed', 'other', 'takeover-failed', 'lost'] as const)(
			'also when an approval finished it: %s',
			async dispatchNotice => {
				pubkyData = { dispatchNotice };
				approve.mockResolvedValueOnce(ok('done'));
				await approveDispatchEnrollment('pubkyauth://x', 'pk:closed', 'secret', store, {} as DispatchEnrollmentReview);
				// Closed right after it, or not: the run that follows an approval asks.
				onDisk = pubkyData;
				await startAgain();
				expect(pubkyData).toEqual({ dispatchNotice: undefined, dispatchReconnect: ['app'] });
				expect(restore.mock.calls.length + takeOverSigning.mock.calls.length).toBe(1);
			},
		);

		it('and asks nothing after an approval when nothing was open', async () => {
			approve.mockResolvedValueOnce(ok('done'));
			await approveDispatchEnrollment('pubkyauth://x', 'pk:fine', 'secret', store, {} as DispatchEnrollmentReview);
			await resumeDispatch('pk:fine', 'secret');
			expect(restore).not.toHaveBeenCalled();
			expect(takeOverSigning).not.toHaveBeenCalled();
			expect(pubkyData?.dispatchNotice).toBeUndefined();
		});

		it('but a sign-in goes on when that cannot be saved', async () => {
			jest.mocked(flushStore).mockRejectedValueOnce(new Error('disk full'));
			expect((await restoreDispatch('pk:closed', 'secret')).isOk()).toBe(true);
			expect(pubkyData?.dispatchReconnect).toEqual(['app']);
		});
	});

	describe('sets the signer up again', () => {
		const native = ['secret', expect.stringMatching(/dispatch-signer$/), 'k', id];
		// Not a start of an account that the Dispatch lost.
		const restoreOnly = [...native, undefined, false];
		/** What goes on with a take-over: the user asked for it. */
		const isGoingOn = (args: unknown[]): boolean => args[5] === true;

		it('with the ID kept from before, and notes who must connect again', async () => {
			entries.set(saved.key, id);
			pubkyData = { dispatchNotice: 'retry' };
			restore.mockResolvedValueOnce(ok({ state: 'signing', reconnect: ['app'] }));
			expect((await restoreDispatch('pk:abc', 'secret')).isOk()).toBe(true);
			expect(restore.mock.calls).toEqual([restoreOnly]);
			expect(pubkyData).toEqual({ dispatchNotice: undefined, dispatchReconnect: ['app'] });

			// Nothing to restore any more: what is noted stays.
			restore.mockResolvedValueOnce(ok({ state: 'signing', reconnect: [] }));
			await restoreDispatch('pk:abc', 'secret');
			expect(pubkyData?.dispatchReconnect).toEqual(['app']);
		});

		it.each([
			['the Dispatch names another one', ok({ state: 'other', reconnect: [] }), 'other-signer'],
			[
				'its first enrollment met another one',
				err(new Error('dispatch-refused/first-enrollment-changed: x')),
				'first-enrollment-changed',
			],
		])('and leaves a pubky another app or phone manages alone: %s', async (_, answer, refusal) => {
			restore.mockResolvedValueOnce(answer);
			const res = await restoreDispatch('pk:abc', 'secret');
			expect(restore.mock.calls).toEqual([['secret', expect.any(String), 'k', undefined, undefined, false]]);
			expect(res.isErr() && res.error).toMatchObject({ code: `dispatch-refused/${refusal}` });
			expect(pubkyData?.dispatchNotice).toBe('other');
		});

		describe('not when going on would disconnect apps', () => {
			const confirm = ok({ state: 'confirm', reconnect: [], lost: ['app'], survey: 's' });
			const isNotDone = (res: Result<unknown>, message = 'auth.dispatchNotReady'): void => {
				expect(res.isErr() && res.error.message).toBe(message);
				expect(pubkyData?.dispatchReconnect).toBeUndefined();
			};

			it('although the user asked for it: the button stays, and only another tap tries again', async () => {
				pubkyData = { dispatchNotice: 'other' };
				takeOverSigning.mockResolvedValueOnce(confirm);
				expect((await restoreDispatch('pk:abc', 'secret', 'takeOver')).isOk()).toBe(true);
				expect(pubkyData?.dispatchReconnect).toBeUndefined();
				expect(pubkyData?.dispatchNotice).toBe('other');
				await resumeDispatch('pk:abc', 'secret');
				await openDispatchStore('pk:abc', 'secret');
				expect(takeOverSigning).toHaveBeenCalledTimes(1);
				expect(pubkyData?.dispatchNotice).toBe('other');
			});

			it('when Ring goes on with a take-over that was stopped: the button is there', async () => {
				pubkyData = { dispatchNotice: 'takeover-failed' };
				restore.mockResolvedValueOnce(confirm);
				isNotDone(await resumeDispatch('pk:abc', 'secret'));
				expect(pubkyData?.dispatchNotice).toBe('other');
				expect(resume).not.toHaveBeenCalled();
			});

			it.each([
				['a sign-in asks', undefined, restoreDispatch],
				['Ring goes on after its one more try was stopped', 'retry' as const, resumeDispatch],
			])('when only %s: the button is there, and no other work starts', async (_, dispatchNotice, ask) => {
				pubkyData = { dispatchNotice };
				restore.mockResolvedValueOnce(confirm);
				isNotDone(await ask('pk:abc', 'secret'));
				expect(pubkyData?.dispatchNotice).toBe('other');
				expect(resume).not.toHaveBeenCalled();
			});

			it('and then approves nothing', async () => {
				installId.mockResolvedValue(ok(undefined));
				restore.mockResolvedValueOnce(confirm);
				isNotDone(await openDispatchStore('pk:abc', 'secret'));
				expect(pubkyData?.dispatchNotice).toBe('other');
			});

			describe.each([
				['"Manage this pubky in Ring"', 'takeOver', takeOverSigning, 'other', 'takeover-failed'],
				['"Set up again"', 'start', restore, 'lost', 'lost'],
			] as const)('until the user agreed after %s', (_, request, call, dispatchNotice, failed) => {
				const ask = (confirmed?: string) => restoreDispatch('pk:abc', 'secret', request, confirmed);
				/** What each call told native that the user agreed to. */
				const agreed = (): unknown[] => call.mock.calls.map(args => args[request === 'start' ? 4 : 3]);
				/** What a Ring that is closed now finds at its next start. */
				let onDisk: ISetPubkyData | undefined;
				beforeEach(() => {
					pubkyData = { dispatchNotice };
					jest.mocked(flushStore).mockImplementation(async () => {
						onDisk = pubkyData;
					});
					resume.mockResolvedValue(ran(`dispatch-refused/${request === 'start' ? 'account-lost' : 'other-signer'}: x`));
				});
				afterEach(() => {
					jest.mocked(flushStore).mockReset().mockImplementation(async () => undefined);
					// Nor do the answers that a failed test leaves unused count for the next one.
					for (const mock of [approve, restore, takeOverSigning]) mock.mockReset();
				});

				it('which it hands out, once it saved a note that no start goes on from', async () => {
					call.mockResolvedValueOnce(confirm);
					const asked = await ask();
					expect(asked.isOk() && asked.value).toEqual({ lost: ['app'], survey: 's' });
					expect(agreed()).toEqual([undefined]);
					expect(onDisk).toMatchObject({ dispatchNotice });
					expect(pubkyData?.dispatchNotice).toBe(dispatchNotice);
				});

				it('and has native go on with exactly that', async () => {
					entries.set(saved.key, id);
					call.mockResolvedValueOnce(ok({ state: 'signing', reconnect: ['app'] }));
					expect((await ask('s')).isOk()).toBe(true);
					const dir = expect.stringMatching(/dispatch-signer$/);
					expect(call.mock.calls).toEqual([
						request === 'start' ? ['secret', dir, 'k', id, 's', true] : ['secret', dir, 'k', 's'],
					]);
					expect(pubkyData).toMatchObject({ dispatchNotice: undefined, dispatchReconnect: ['app'] });
				});

				it('and hands out what changed since they were asked', async () => {
					call.mockResolvedValueOnce(ok({ state: 'confirm', reconnect: [], lost: ['app', 'shop'], survey: 'new' }));
					const asked = await ask('s');
					expect(asked.isOk() && asked.value).toEqual({ lost: ['app', 'shop'], survey: 'new' });
					expect(onDisk).toMatchObject({ dispatchNotice });
				});

				it.each([
					['has no survey', { lost: ['app'] }],
					['has an empty survey', { lost: ['app'], survey: '' }],
					['names no app', { lost: [], survey: 's' }],
					['cannot name one of them', { lost: ['app', 'dispatch-app:yfcb'], survey: 's' }],
				])('but asks nothing when the answer %s', async (__, answer) => {
					call.mockResolvedValueOnce(ok({ state: 'confirm', reconnect: [], ...answer }));
					isNotDone(await ask(), 'manageInRing.failed');
					expect(agreed()).toEqual([undefined]);
					expect(pubkyData?.dispatchNotice).toBe(dispatchNotice);
				});

				it('but asks nothing when that note cannot be saved', async () => {
					call.mockImplementationOnce(async () => {
						jest.mocked(flushStore).mockRejectedValueOnce(new Error('disk full'));
						return confirm;
					});
					isNotDone(await ask(), 'manageInRing.failed');
					expect(agreed()).toEqual([undefined]);
				});

				it.each([
					'dispatch-pending/retry: offline',
					'dispatch-pending/clock: 2020',
					'dispatch-pending/unconfirmed: x',
					'dispatch-refused/other-signer: x',
					'dispatch-refused/first-account-present: x',
					'dispatch-refused/first-enrollment-changed: x',
					'dispatch-refused/account-lost: x',
					'dispatch-refused/update-required: x',
					'dispatch-refused/restore: x',
					'dispatch-refused/label-taken: app',
					'dispatch-refused/confirm: x',
					'not from the signer',
					// Whatever it says.
					'dispatch-pending/retry: {"state":"confirm","reconnect":[],"lost":["app"],"survey":"s"}',
				])('and never asks after an error: %s', async failure => {
					call.mockResolvedValueOnce(err(new Error(failure)));
					expect((await ask()).isErr()).toBe(true);
					expect(agreed()).toEqual([undefined]);
				});

				it('nor when native throws', async () => {
					call.mockRejectedValueOnce(new Error('confirm'));
					await expect(ask()).rejects.toThrow('confirm');
					expect(agreed()).toEqual([undefined]);
				});

				it.each([
					['dispatch-pending/retry: offline', 'manageInRing.failed'],
					['dispatch-pending/clock: 2020', 'auth.dispatchPending.clock'],
					['dispatch-refused/update-required: x', 'auth.dispatchOutdated'],
					['dispatch-refused/restore: records', 'manageInRing.failed'],
				])('and a failure after that is one like any other, which no start repeats for them: %s', async (failure, message) => {
					call.mockResolvedValueOnce(err(new Error(failure)));
					isNotDone(await ask('s'), message);
					expect(pubkyData?.dispatchNotice).toBe(failed);

					restore.mockResolvedValue(confirm);
					pubkyData = onDisk;
					await resumeDispatch('pk:abc', 'secret');
					await resumeDispatch('pk:abc', 'secret');
					const after = restore.mock.calls.slice(request === 'start' ? 1 : 0);
					expect(after.map(args => args[4])).toEqual(request === 'start' ? [] : [undefined]);
					expect(agreed()[0]).toBe('s');
					expect(call).toHaveBeenCalledTimes(1);
					expect(pubkyData?.dispatchNotice).toBe(dispatchNotice);
				});
			});
		});

		it('for a pubky another one manages only when the user asks for it', async () => {
			entries.set(saved.key, id);
			pubkyData = { dispatchNotice: 'other' };
			takeOverSigning.mockImplementationOnce(async () => {
				// Closed now, the next start still knows what the user asked for.
				expect(pubkyData?.dispatchNotice).toBe('takeover-failed');
				return ok({ state: 'signing', reconnect: ['app'] });
			});
			const newId = 'ef'.repeat(16);
			installId.mockResolvedValue(ok(newId));
			expect((await restoreDispatch('pk:abc', 'secret', 'takeOver')).isOk()).toBe(true);
			expect(takeOverSigning.mock.calls).toEqual([['secret', expect.stringMatching(/dispatch-signer$/), 'k', undefined]]);
			expect(restore).not.toHaveBeenCalled();
			expect(pubkyData).toEqual({ dispatchNotice: undefined, dispatchReconnect: ['app'] });
			expect(entries.get(saved.key)).toBe(newId);
		});

		it.each([
			['dispatch-pending/retry: offline', 'retry', 'auth.dispatchNotReady'],
			['dispatch-pending/clock: 2020', 'clock', 'auth.dispatchPending.clock'],
			['dispatch-refused/restore: records', 'restore', 'auth.dispatchRefused.restore'],
		])('later after %s', async (failure, notice, message) => {
			restore.mockResolvedValue(err(new Error(failure)));
			const res = await restoreDispatch('pk:abc', 'secret');
			expect(res.isErr() && res.error.message).toBe(message);
			expect(pubkyData?.dispatchNotice).toBe(notice);

			// The next resume tries again, never as a take-over.
			resume.mockResolvedValue(ran());
			expect((await resumeDispatch('pk:abc', 'secret')).isErr()).toBe(true);
			expect(resume).not.toHaveBeenCalled();
			restore.mockResolvedValueOnce(ok({ state: 'signing', reconnect: [] }));
			const resumed = await resumeDispatch('pk:abc', 'secret');
			expect(resumed.isOk() && resumed.value).toBe(true);
			expect(pubkyData?.dispatchNotice).toBeUndefined();
			expect(restore).toHaveBeenCalledTimes(3);
			expect(takeOverSigning).not.toHaveBeenCalled();
		});

		it.each([
			// No app asked for it.
			['dispatch-pending/retry: offline', 'manageInRing.failed'],
			['dispatch-pending/clock: 2020', 'auth.dispatchPending.clock'],
			['dispatch-refused/update-required: x', 'auth.dispatchOutdated'],
		])('once more for a take-over stopped by %s, then only for the user', async (failure, message) => {
			resume.mockResolvedValue(ran());
			takeOverSigning.mockResolvedValue(err(new Error(failure)));
			const taken = await restoreDispatch('pk:abc', 'secret', 'takeOver');
			expect(taken.isErr() && taken.error.message).toBe(message);
			expect(pubkyData?.dispatchNotice).toBe('takeover-failed');

			restore.mockResolvedValueOnce(err(new Error('dispatch-refused/restore: records')));
			expect((await resumeDispatch('pk:abc', 'secret')).isErr()).toBe(true);
			expect(resume).not.toHaveBeenCalled();
			expect(pubkyData?.dispatchNotice).toBe('other');

			await resumeDispatch('pk:abc', 'secret');
			// Only whether that went through all the same.
			expect(restore.mock.calls.slice(1)).toEqual([native]);
			expect(takeOverSigning).toHaveBeenCalledTimes(1);
			expect(pubkyData?.dispatchNotice).toBe('other');
		});

		describe('for a take-over that was stopped, in place of nobody but the one at the tap', () => {
			const before = 'ab'.repeat(16);
			const stopped: ISetPubkyData = { dispatchNotice: 'takeover-failed', dispatchTakeOverFrom: before };
			const goingOn = [...native.slice(0, 3), before, undefined, true];
			beforeEach(() => {
				entries.set(saved.key, id);
				pubkyData = stopped;
				resume.mockResolvedValue(ran());
			});

			it('which native checks with that one\'s ID', async () => {
				restore.mockResolvedValueOnce(ok({ state: 'signing', reconnect: [] }));
				expect((await resumeDispatch('pk:abc', 'secret')).isOk()).toBe(true);
				expect(restore.mock.calls).toEqual([goingOn]);
				expect(takeOverSigning).not.toHaveBeenCalled();
				expect(pubkyData?.dispatchNotice).toBeUndefined();
			});

			it('so another one since then goes on managing the pubky, until the user taps again', async () => {
				restore.mockResolvedValueOnce(ok({ state: 'other', reconnect: [] }));
				const resumed = await resumeDispatch('pk:abc', 'secret');
				expect(resumed.isErr() && resumed.error).toMatchObject({ code: 'dispatch-refused/other-signer' });
				expect(pubkyData?.dispatchNotice).toBe('other');
				restore.mockResolvedValueOnce(ok({ state: 'other', reconnect: [] }));
				await resumeDispatch('pk:abc', 'secret');
				// Only whether this Ring manages it by now.
				expect(restore.mock.calls).toEqual([goingOn, native]);
				expect(takeOverSigning).not.toHaveBeenCalled();
				expect(pubkyData?.dispatchNotice).toBe('other');

				takeOverSigning.mockResolvedValueOnce(ok({ state: 'signing', reconnect: [] }));
				expect((await restoreDispatch('pk:abc', 'secret', 'takeOver')).isOk()).toBe(true);
				expect(pubkyData?.dispatchNotice).toBeUndefined();
			});

			it('nor of anybody when that one was not known', async () => {
				pubkyData = { dispatchNotice: 'takeover-failed' };
				restore.mockResolvedValueOnce(ok({ state: 'other', reconnect: [] }));
				await resumeDispatch('pk:abc', 'secret');
				expect(restore.mock.calls).toEqual([[...native.slice(0, 3), undefined, undefined, true]]);
				expect(pubkyData?.dispatchNotice).toBe('other');
			});

			it.each(['dispatch-pending/retry: offline', 'dispatch-pending/clock: 2020'])(
				'and later when that cannot be found out: %s',
				async failure => {
					restore.mockResolvedValueOnce(err(new Error(failure)));
					expect((await resumeDispatch('pk:abc', 'secret')).isErr()).toBe(true);
					expect(pubkyData).toMatchObject(stopped);

					restore.mockResolvedValueOnce(ok({ state: 'signing', reconnect: [] }));
					expect((await resumeDispatch('pk:abc', 'secret')).isOk()).toBe(true);
					expect(restore.mock.calls).toEqual([goingOn, goingOn]);
					expect(pubkyData?.dispatchNotice).toBeUndefined();
				},
			);
		});

		it('says that Ring needs an update also to an approval that goes on with a take-over', async () => {
			pubkyData = { dispatchNotice: 'takeover-failed' };
			restore.mockResolvedValueOnce(err(new Error('dispatch-refused/update-required: x')));
			const opened = await openDispatchStore('pk:abc', 'secret');
			expect(opened.isErr() && opened.error.message).toBe('auth.dispatchOutdated');
			expect(opened.isErr() && isRingOutdated(opened.error)).toBe(true);
		});

		it.each([
			['finds out that this Ring manages the pubky', ok({ state: 'signing', reconnect: ['app'] }), undefined],
			['leaves the pubky to the one that manages it', ok({ state: 'other', reconnect: [] }), 'other'],
		])('never a third time: once the app was closed during the second, Ring %s', async (_, found, notice) => {
			entries.set(saved.key, id);
			resume.mockResolvedValue(ran());
			pubkyData = { dispatchNotice: 'takeover-failed' };
			const run = Promise.withResolvers<Awaited<ReturnType<typeof dispatchRestore>>>();
			restore.mockReturnValueOnce(run.promise);
			const resumed = resumeDispatch('pk:abc', 'secret');
			await new Promise(resolve => setImmediate(resolve));
			expect(restore).toHaveBeenCalledTimes(1);
			const kept = pubkyData;
			run.resolve(ok({ state: 'signing', reconnect: [] }));
			expect((await resumed).isOk()).toBe(true);
			expect(pubkyData?.dispatchNotice).toBeUndefined();
			restore.mockClear();

			// What was kept while it ran is all that a start after closing the app has.
			pubkyData = kept;
			restore.mockResolvedValueOnce(found);
			await resumeDispatch('pk:abc', 'secret');
			expect(restore.mock.calls).toEqual([restoreOnly]);
			expect(takeOverSigning).not.toHaveBeenCalled();
			expect(pubkyData?.dispatchNotice).toBe(notice);
		});

		it('with a resume of the same pubky waiting for it, and none of another one', async () => {
			pubkyData = { dispatchNotice: 'takeover-failed' };
			jest.mocked(getPubkyDataFromStore).mockImplementation(pubky =>
				(pubky === 'pk:abc' ? pubkyData : {}) as ReturnType<typeof getPubkyDataFromStore>,
			);
			let taken = false;
			resume.mockImplementation(async (secret: string) =>
				ran(taken || secret === 'other' ? null : 'dispatch-refused/other-signer: x'),
			);
			const run = Promise.withResolvers<Awaited<ReturnType<typeof dispatchRestore>>>();
			restore.mockReturnValueOnce(run.promise);
			const started = resumeDispatch('pk:abc', 'secret');
			await new Promise(resolve => setImmediate(resolve));
			expect(restore).toHaveBeenCalledTimes(1);

			const signedIn = resumeDispatch('pk:abc', 'secret');
			expect((await resumeDispatch('pk:def', 'other')).isOk()).toBe(true);
			await new Promise(resolve => setImmediate(resolve));
			expect(resume.mock.calls.map(([secret]) => secret)).toEqual(['other']);

			taken = true;
			run.resolve(ok({ state: 'signing', reconnect: ['app'] }));
			expect((await started).isOk()).toBe(true);
			expect((await signedIn).isOk()).toBe(true);
			expect(restore).toHaveBeenCalledTimes(1);
			expect(pubkyData).toEqual({ dispatchNotice: undefined, dispatchReconnect: ['app'] });
		});

		it('with the note about it saved before it starts', async () => {
			const steps: unknown[] = [];
			jest.mocked(flushStore).mockImplementationOnce(async () => {
				await new Promise(resolve => setImmediate(resolve));
				steps.push(pubkyData?.dispatchNotice);
			});
			takeOverSigning.mockImplementationOnce(async () => {
				steps.push('started');
				return ok({ state: 'signing', reconnect: [] });
			});
			expect((await restoreDispatch('pk:abc', 'secret', 'takeOver')).isOk()).toBe(true);
			expect(steps).toEqual(['takeover-failed', 'started']);
		});

		it('for a take-over also while the ID kept from before cannot be read', async () => {
			readEntry.mockImplementation(async ({ key }: { key: string }) =>
				key === saved.key ? { status: 'error' } : { status: 'found', value: 'k' },
			);
			takeOverSigning.mockResolvedValueOnce(ok({ state: 'signing', reconnect: [] }));
			expect((await restoreDispatch('pk:abc', 'secret', 'takeOver')).isOk()).toBe(true);
			expect(pubkyData?.dispatchNotice).toBeUndefined();
		});

		it('leaves that time unused while it waits for another call that signs', async () => {
			const run = Promise.withResolvers<Awaited<ReturnType<typeof dispatchResume>>>();
			resume.mockReturnValueOnce(run.promise).mockResolvedValue(ran());
			const running = resumeDispatch('pk:abc', 'secret');
			await new Promise(resolve => setImmediate(resolve));
			expect(resume).toHaveBeenCalledTimes(1);

			pubkyData = { dispatchNotice: 'takeover-failed' };
			const taking = Promise.withResolvers<Awaited<ReturnType<typeof dispatchRestore>>>();
			// The run before asks, too, whether this Ring manages the pubky by now.
			restore.mockImplementation(async (...args) =>
				isGoingOn(args) ? taking.promise : ok({ state: 'other', reconnect: [] }),
			);
			const resumed = resumeDispatch('pk:abc', 'secret');
			await new Promise(resolve => setImmediate(resolve));
			expect(restore).not.toHaveBeenCalled();
			expect(pubkyData?.dispatchNotice).toBe('takeover-failed');

			run.resolve(ran());
			await running;
			await new Promise(resolve => setImmediate(resolve));
			expect(restore.mock.calls.filter(isGoingOn)).toHaveLength(1);
			expect(pubkyData?.dispatchNotice).toBe('retry');
			taking.resolve(ok({ state: 'signing', reconnect: [] }));
			expect((await resumed).isOk()).toBe(true);
			expect(pubkyData?.dispatchNotice).toBeUndefined();
		});

		it('at the next resume when the app was closed during a take-over', async () => {
			pubkyData = { dispatchNotice: 'takeover-failed' };
			restore.mockResolvedValue(ok({ state: 'signing', reconnect: [] }));
			resume.mockResolvedValue(ran());
			const resumed = await resumeDispatch('pk:abc', 'secret');
			expect(resumed.isOk() && resumed.value).toBe(true);
			expect(pubkyData?.dispatchNotice).toBeUndefined();
			expect(restore).toHaveBeenCalledTimes(1);
			expect(takeOverSigning).not.toHaveBeenCalled();
		});

		it('once only when a resume waited for the take-over', async () => {
			pubkyData = { dispatchNotice: 'other' };
			let finish: () => void = () => undefined;
			takeOverSigning.mockImplementationOnce(async () => {
				await new Promise<void>(resolve => {
					finish = resolve;
				});
				return ok({ state: 'signing', reconnect: ['app'] });
			});
			resume.mockResolvedValue(ran());
			const taken = restoreDispatch('pk:abc', 'secret', 'takeOver');
			await new Promise(resolve => setImmediate(resolve));
			expect(pubkyData?.dispatchNotice).toBe('takeover-failed');
			// A sign-in meanwhile finds the take-over that is still running.
			const resumed = resumeDispatch('pk:abc', 'secret');
			takeOverSigning.mockResolvedValue(err(new Error('dispatch-pending/retry: offline')));
			await new Promise(resolve => setImmediate(resolve));
			finish();
			expect((await taken).isOk()).toBe(true);
			expect((await resumed).isOk()).toBe(true);
			expect(takeOverSigning).toHaveBeenCalledTimes(1);
			expect(pubkyData).toEqual({ dispatchNotice: undefined, dispatchReconnect: ['app'] });
		});

		it.each([
			['no signer here', undefined],
			['a signer here', id],
		])('by finishing a stopped take-over before an approval, with %s', async (_, here) => {
			installId.mockResolvedValue(ok(here));
			pubkyData = { dispatchNotice: 'takeover-failed' };
			restore.mockResolvedValueOnce(ok({ state: 'signing', reconnect: [] }));
			expect((await openDispatchStore('pk:abc', 'secret')).isOk()).toBe(true);
			expect(restore.mock.calls.filter(isGoingOn)).toHaveLength(1);
			expect(pubkyData?.dispatchNotice).toBeUndefined();

			// That was the one time: after it only the user starts it.
			pubkyData = { dispatchNotice: 'takeover-failed' };
			restore.mockResolvedValueOnce(err(new Error('dispatch-refused/restore: records')));
			const opened = await openDispatchStore('pk:abc', 'secret');
			expect(opened.isErr() && opened.error.message).toBe('auth.dispatchNotReady');
			expect(restore.mock.calls.filter(isGoingOn)).toHaveLength(2);
			expect(takeOverSigning).not.toHaveBeenCalled();
			expect(pubkyData?.dispatchNotice).toBe('other');
		});

		describe('and finds that a later run finished a take-over that had failed', () => {
			const signIn = async (): Promise<void> => {
				pubkyData = { dispatchNotice: 'other' };
				resume.mockResolvedValueOnce(ran());
				expect((await resumeDispatch('pk:abc', 'secret')).isOk()).toBe(true);
			};

			it('so the button goes, and the page can say who has to connect again', async () => {
				restore.mockResolvedValueOnce(ok({ state: 'signing', reconnect: ['app'] }));
				await signIn();
				expect(restore.mock.calls).toEqual([native]);
				expect(takeOverSigning).not.toHaveBeenCalled();
				expect(pubkyData).toEqual({ dispatchNotice: undefined, dispatchReconnect: ['app'] });
			});

			it.each([
				['the signer here never managed it', ok({ state: 'none', reconnect: [] })],
				['another one manages it', ok({ state: 'other', reconnect: [] })],
			])('but not when %s', async (_, answer) => {
				restore.mockResolvedValueOnce(answer);
				await signIn();
				expect(restore).toHaveBeenCalledTimes(1);
				expect(pubkyData?.dispatchNotice).toBe('other');
				expect(pubkyData?.dispatchNoticeUnchecked).toBeUndefined();
			});

			it('but not when Ring cannot tell, until the next run can', async () => {
				restore.mockResolvedValueOnce(err(new Error('dispatch-pending/retry: offline')));
				await signIn();
				expect(restore).toHaveBeenCalledTimes(1);
				expect(pubkyData).toEqual({ dispatchNotice: 'other', dispatchNoticeUnchecked: true });
				restore.mockResolvedValueOnce(ok({ state: 'signing', reconnect: [] }));
				resume.mockResolvedValueOnce(ran());
				await resumeDispatch('pk:abc', 'secret');
				expect(pubkyData).toEqual({ dispatchNotice: undefined });
			});

			it('nor asks when there is no signer here', async () => {
				installId.mockResolvedValue(ok(undefined));
				await signIn();
				expect(restore).not.toHaveBeenCalled();
				expect(pubkyData).toEqual({ dispatchNotice: 'other' });
			});
		});

		describe('that the signer refuses to go on with', () => {
			const refusal = 'dispatch-refused/restore: x';
			const refused = err<never>(new Error(refusal));
			const approveApp = (): Promise<Result<string>> =>
				approveDispatchEnrollment(
					'pubkyauth://x',
					'pk:abc',
					'secret',
					{ dir: '/d', key: 'k' },
					{} as DispatchEnrollmentReview,
				);
			const calls: [string, jest.Mock, Result<never> | ReturnType<typeof ran>, () => Promise<Result<unknown>>][] = [
				['a run', resume, ran(refusal), () => resumeDispatch('pk:abc', 'secret')],
				['a restore', restore, refused, () => restoreDispatch('pk:abc', 'secret')],
				['an approval', approve, refused, approveApp],
				['a revocation', revoke, refused, () => revokeDispatchApp('shop.example', 'pk:abc', 'secret')],
			];
			/** The calls that may start the pubky again. */
			const starts = (): unknown[][] => restore.mock.calls.filter(([, , , , , startAgain]) => startAgain);

			it.each(calls)('never by itself, but the page can offer it: %s finds that', async (_, call, answer, ask) => {
				call.mockResolvedValueOnce(answer);
				await ask();
				expect(pubkyData?.dispatchNotice).toBe('restore');
				expect(starts()).toEqual([]);
				expect(takeOverSigning).not.toHaveBeenCalled();
			});

			it.each([
				'dispatch-pending/retry: offline',
				'dispatch-pending/clock: 2020',
				'dispatch-refused/link: x',
				'dispatch-refused/store: x',
				'not from the signer',
			])('is not offered after %s', async failure => {
				for (const [, call, , ask] of calls) {
					call.mockResolvedValueOnce(call === resume ? ran(failure) : err(new Error(failure)));
					await ask();
					expect(pubkyData?.dispatchNotice).not.toBe('restore');
				}
			});

			it.each(calls)('leaves another one that manages the pubky noted: %s', async (_, call, answer, ask) => {
				pubkyData = { dispatchNotice: 'other' };
				call.mockResolvedValueOnce(answer);
				await ask();
				expect(pubkyData?.dispatchNotice).toBe('other');
			});

			it('starts the pubky again when the user asks, without displacing another one', async () => {
				readEntry.mockResolvedValue({ status: 'found', value: id });
				pubkyData = { dispatchNotice: 'restore' };
				restore.mockResolvedValueOnce(ok({ state: 'signing', reconnect: ['app'] }));
				expect((await restoreDispatch('pk:abc', 'secret', 'start')).isOk()).toBe(true);
				expect(restore.mock.calls).toEqual([['secret', expect.any(String), id, id, undefined, true]]);
				expect(takeOverSigning).not.toHaveBeenCalled();
				expect(pubkyData).toEqual({ dispatchReconnect: ['app'], dispatchReconnectUntold: true });
			});

			it.each([
				'dispatch-pending/retry: offline',
				'dispatch-pending/clock: 2020',
				'dispatch-refused/restore: x',
			])('keeps the button after a start that failed: %s', async failure => {
				pubkyData = { dispatchNotice: 'restore' };
				restore.mockResolvedValueOnce(err(new Error(failure)));
				expect((await restoreDispatch('pk:abc', 'secret', 'start')).isErr()).toBe(true);
				expect(pubkyData?.dispatchNotice).toBe('restore');
			});

			it('keeps the button when starting would disconnect apps, until the user agreed', async () => {
				pubkyData = { dispatchNotice: 'restore' };
				restore.mockResolvedValueOnce(ok({ state: 'confirm', reconnect: [], lost: ['app'], survey: 's' }));
				const asked = await restoreDispatch('pk:abc', 'secret', 'start');
				expect(asked.isOk() && asked.value).toEqual({ lost: ['app'], survey: 's' });
				expect(pubkyData?.dispatchNotice).toBe('restore');
				// A no leaves nothing open.
				resume.mockResolvedValue(ran());
				await resumeDispatch('pk:abc', 'secret');
				expect(restore).toHaveBeenCalledTimes(1);
				expect(pubkyData?.dispatchNotice).toBe('restore');
			});

			/** An approval found the refusal: no restore is open. */
			const refusedApproval = async (): Promise<void> => {
				approve.mockResolvedValueOnce(refused);
				await approveApp();
				expect(pubkyData?.dispatchNotice).toBe('restore');
			};

			it.each([
				['fails offline', false],
				['is cut off as Ring closes', true],
			])('keeps a later restore open, and the button, when it %s', async (_, isCutOff) => {
				await refusedApproval();
				let onDisk: ISetPubkyData | undefined;
				jest.mocked(flushStore).mockImplementation(async () => {
					onDisk = pubkyData;
				});
				let atCall: ISetPubkyData | undefined;
				const offline = err<never>(new Error('dispatch-pending/retry: offline'));
				let end = (): void => undefined;
				restore.mockImplementationOnce(() => {
					atCall = onDisk;
					// Closed now, nothing after this is written.
					return isCutOff ? new Promise(resolve => (end = () => resolve(offline))) : Promise.resolve(offline);
				});
				const restored = restoreDispatch('pk:abc', 'secret');
				for (let i = 0; i < 50 && !atCall; i++) await new Promise(resolve => setImmediate(resolve));
				end();
				await restored;
				jest.mocked(flushStore).mockReset().mockImplementation(async () => undefined);
				expect(atCall).toMatchObject({ dispatchNotice: 'restore', dispatchNoticeUnchecked: true });

				// The next start of Ring asks for it again.
				pubkyData = atCall;
				restore.mockResolvedValueOnce(offline);
				await resumeDispatch('pk:abc', 'secret');
				expect(restore).toHaveBeenCalledTimes(2);
				expect(pubkyData?.dispatchNotice).toBe('restore');
			});

			it('keeps the button after a run that had nothing to do', async () => {
				await refusedApproval();
				resume.mockResolvedValueOnce(ran());
				await resumeDispatch('pk:abc', 'secret');
				expect(pubkyData?.dispatchNotice).toBe('restore');
			});

			it('has the button go once a run sends an approval', async () => {
				await refusedApproval();
				resume.mockResolvedValueOnce(
					ran(null, { appId: 'app', clientId: 'shop.example', outcome: 'completed', error: null }),
				);
				await resumeDispatch('pk:abc', 'secret');
				expect(pubkyData?.dispatchNotice).toBeUndefined();
			});

			it('has the button go once a revocation goes through', async () => {
				await refusedApproval();
				revoke.mockResolvedValueOnce(ok(true));
				await revokeDispatchApp('shop.example', 'pk:abc', 'secret');
				expect(pubkyData?.dispatchNotice).toBeUndefined();
				expect(restore).not.toHaveBeenCalled();
			});

			it('sends a kept revocation with the next run after an approval, although a restore would fail', async () => {
				revoke.mockResolvedValueOnce(refused);
				await revokeDispatchApp('shop.example', 'pk:abc', 'secret');
				expect(pubkyData?.dispatchNotice).toBe('restore');
				approve.mockResolvedValueOnce(ok('done'));
				await approveApp();
				expect(pubkyData?.dispatchNotice).toBeUndefined();

				restore.mockResolvedValue(refused);
				resume.mockResolvedValueOnce(ran());
				await resumeDispatch('pk:abc', 'secret');
				expect(resume).toHaveBeenCalledTimes(1);
				expect(restore).not.toHaveBeenCalled();
				restore.mockReset();
			});

			it('opens no restore when setting up cannot open the store', async () => {
				pubkyData = { dispatchNotice: 'restore' };
				readEntry.mockResolvedValueOnce({ status: 'error', locked: true, error: new Error('locked') });
				expect((await restoreDispatch('pk:abc', 'secret', 'start')).isErr()).toBe(true);
				expect(restore).not.toHaveBeenCalled();
				expect(pubkyData).toEqual({ dispatchNotice: 'restore' });
			});

			it('keeps the button when setting up is refused after the offer went', async () => {
				pubkyData = { dispatchNotice: 'restore' };
				restore.mockImplementationOnce(async () => {
					pubkyData = {};
					return refused;
				});
				await restoreDispatch('pk:abc', 'secret', 'start');
				expect(pubkyData?.dispatchNotice).toBe('restore');
			});

			it('leaves nothing open when setting up is refused with no restore open', async () => {
				revoke.mockResolvedValueOnce(err(new Error('dispatch-pending/retry: offline')));
				await revokeDispatchApp('shop.example', 'pk:abc', 'secret');
				pubkyData = { ...pubkyData, dispatchNotice: 'restore' };
				restore.mockResolvedValueOnce(refused);
				const started = await restoreDispatch('pk:abc', 'secret', 'start');
				expect(started.isErr() && started.error.message).toBe('manageInRing.failed');
				expect(pubkyData?.dispatchNotice).toBe('restore');
				expect(pubkyData?.dispatchNoticeUnchecked).toBeUndefined();

				resume.mockResolvedValueOnce(ran());
				await resumeDispatch('pk:abc', 'secret');
				expect(resume).toHaveBeenCalledTimes(1);
				expect(restore).toHaveBeenCalledTimes(1);
			});

			it.each<ISetPubkyData>([
				{ dispatchNotice: 'retry' },
				{ dispatchNotice: 'restore', dispatchNoticeUnchecked: true },
			])('keeps a restore open that setting up is refused for, noted as %j', async noted => {
				pubkyData = noted;
				restore.mockResolvedValueOnce(refused);
				await restoreDispatch('pk:abc', 'secret', 'start');
				expect(pubkyData).toMatchObject({ dispatchNotice: 'restore', dispatchNoticeUnchecked: true });
			});

			it('says that the account is lost when setting up finds that after the offer went', async () => {
				pubkyData = { dispatchNotice: 'restore' };
				restore.mockImplementationOnce(async () => {
					pubkyData = { dispatchNotice: 'retry' };
					return err(new Error('dispatch-refused/account-lost: x'));
				});
				await restoreDispatch('pk:abc', 'secret', 'start');
				expect(pubkyData?.dispatchNotice).toBe('lost');
			});

			it('says that the account is lost when setting up finds that', async () => {
				await refusedApproval();
				restore.mockResolvedValueOnce(err(new Error('dispatch-refused/account-lost: x')));
				expect((await restoreDispatch('pk:abc', 'secret', 'start')).isErr()).toBe(true);
				expect(pubkyData?.dispatchNotice).toBe('lost');
				// The next start of Ring.
				resume.mockResolvedValue(ran('dispatch-refused/account-lost: x'));
				await resumeDispatch('pk:abc', 'secret');
				expect(pubkyData?.dispatchNotice).toBe('lost');
				expect(restore).toHaveBeenCalledTimes(1);
			});

			it('keeps the button after a run that leaves something waiting', async () => {
				pubkyData = { dispatchNotice: 'restore' };
				resume.mockResolvedValueOnce(ran('dispatch-pending/retry: offline'));
				await resumeDispatch('pk:abc', 'secret');
				expect(pubkyData?.dispatchNotice).toBe('restore');
			});

			it.each([
				['a restore', restore, (): Promise<unknown> => restoreDispatch('pk:abc', 'secret'), undefined],
				['an approval over a restore that is open', approve, approveApp, 'retry' as const],
			])('asks again for the restore after %s', async (_, call, ask, dispatchNotice) => {
				pubkyData = { dispatchNotice };
				call.mockResolvedValueOnce(refused);
				resume.mockResolvedValue(ran());
				await ask();
				expect(pubkyData?.dispatchNotice).toBe('restore');

				const before = restore.mock.calls.length;
				restore.mockResolvedValueOnce(ok({ state: 'signing', reconnect: [] }));
				await resumeDispatch('pk:abc', 'secret');
				expect(restore).toHaveBeenCalledTimes(before + 1);
				expect(starts()).toEqual([]);
				expect(pubkyData?.dispatchNotice).toBeUndefined();
			});

			it.each([
				['with no restore open', undefined, undefined],
				['with a restore open', true, 'retry'],
			])('has the button go once an approval goes through %s', async (_, dispatchNoticeUnchecked, notice) => {
				pubkyData = { dispatchNotice: 'restore', dispatchNoticeUnchecked };
				approve.mockResolvedValueOnce(ok('done'));
				await approveApp();
				expect(pubkyData?.dispatchNotice).toBe(notice);
			});
		});

		describe('of an account that the Dispatch lost', () => {
			const lost = err<never>(new Error('dispatch-refused/account-lost: x'));
			const runLost = ran('dispatch-refused/account-lost: x');
			const offline = err<never>(new Error('dispatch-pending/retry: offline'));
			const approveApp = (): Promise<Result<string>> =>
				approveDispatchEnrollment(
					'pubkyauth://x',
					'pk:abc',
					'secret',
					{ dir: '/d', key: 'k' },
					{} as DispatchEnrollmentReview,
				);

			it.each([
				['a run', resume, runLost, (): Promise<Result<unknown>> => resumeDispatch('pk:abc', 'secret')],
				['a restore', restore, lost, (): Promise<Result<unknown>> => restoreDispatch('pk:abc', 'secret')],
				['an approval', approve, lost, approveApp],
			])('never by itself, but the page can offer it: %s finds that', async (_, call, answer, ask) => {
				call.mockResolvedValue(answer);
				expect((await ask()).isErr()).toBe(true);
				expect(pubkyData?.dispatchNotice).toBe('lost');

				// Runs go on: the user may have started it, or Dispatch may have it again.
				resume.mockResolvedValue(runLost);
				const runsBefore = resume.mock.calls.length;
				await resumeDispatch('pk:abc', 'secret');
				await resumeDispatch('pk:abc', 'secret');
				expect(resume).toHaveBeenCalledTimes(runsBefore + 2);
				expect(pubkyData?.dispatchNotice).toBe('lost');
				expect(takeOverSigning).not.toHaveBeenCalled();
				expect(showToast).not.toHaveBeenCalled();
			});

			it.each([
				['a run', resume, (): Promise<Result<unknown>> => resumeDispatch('pk:abc', 'secret')],
				['a restore', restore, (): Promise<Result<unknown>> => restoreDispatch('pk:abc', 'secret')],
				['an approval', approve, approveApp],
			])('not after an outage: %s that is offline says nothing about it', async (_, call, ask) => {
				call.mockResolvedValueOnce(offline);
				await ask();
				expect(pubkyData?.dispatchNotice).not.toBe('lost');
			});

			it('refuses an approval that has to set the signer up first, and says what to do', async () => {
				installId.mockResolvedValue(ok(undefined));
				restore.mockResolvedValueOnce(lost);
				const opened = await openDispatchStore('pk:abc', 'secret');
				expect(opened.isErr() && opened.error).toMatchObject({
					code: 'dispatch-refused/account-lost',
					message: 'auth.dispatchRefused.account-lost',
				});
			});

			/** The restores that may start a lost account again. */
			const starts = (): unknown[][] => restore.mock.calls.filter(([, , , , , startAgain]) => startAgain);

			it('when the user asks for it, in one call that never displaces another one', async () => {
				readEntry.mockResolvedValue({ status: 'found', value: id });
				pubkyData = { dispatchNotice: 'lost' };
				restore.mockImplementationOnce(async () => {
					expect(pubkyData?.dispatchNotice).toBe('lost');
					return ok({ state: 'signing', reconnect: ['app'] });
				});
				expect((await restoreDispatch('pk:abc', 'secret', 'start')).isOk()).toBe(true);
				expect(restore.mock.calls).toEqual([['secret', expect.any(String), id, id, undefined, true]]);
				expect(takeOverSigning).not.toHaveBeenCalled();
				expect(pubkyData).toEqual({ dispatchReconnect: ['app'], dispatchReconnectUntold: true });
			});

			it('but not when that would disconnect apps: the button stays, as nobody else manages the pubky', async () => {
				pubkyData = { dispatchNotice: 'lost' };
				restore.mockResolvedValueOnce(ok({ state: 'confirm', reconnect: [], lost: ['app'], survey: 's' }));
				await restoreDispatch('pk:abc', 'secret', 'start');
				expect(restore).toHaveBeenCalledTimes(1);
				expect(pubkyData?.dispatchNotice).toBe('lost');
			});

			it.each([
				['dispatch-pending/retry: offline', 'manageInRing.failed'],
				['dispatch-pending/clock: 2020', 'auth.dispatchPending.clock'],
				['dispatch-refused/update-required: x', 'auth.dispatchOutdated'],
				['dispatch-refused/account-lost: x', 'manageInRing.failed'],
			])('and only then again after it failed: %s', async (failure, message) => {
				pubkyData = { dispatchNotice: 'lost' };
				restore.mockResolvedValueOnce(err(new Error(failure)));
				const started = await restoreDispatch('pk:abc', 'secret', 'start');
				expect(started.isErr() && started.error.message).toBe(message);
				expect(pubkyData?.dispatchNotice).toBe('lost');

				resume.mockResolvedValue(runLost);
				await resumeDispatch('pk:abc', 'secret');
				installId.mockResolvedValueOnce(ok(undefined));
				restore.mockResolvedValueOnce(lost);
				await openDispatchStore('pk:abc', 'secret');
				expect(restore).toHaveBeenCalledTimes(2);
				expect(starts()).toHaveLength(1);
				expect(takeOverSigning).not.toHaveBeenCalled();
				expect(pubkyData?.dispatchNotice).toBe('lost');
			});

			it('and a run that finishes an interrupted start has the button go', async () => {
				pubkyData = { dispatchNotice: 'lost' };
				resume.mockResolvedValueOnce(ran());
				restore.mockResolvedValueOnce(ok({ state: 'signing', reconnect: ['app'] }));
				expect((await resumeDispatch('pk:abc', 'secret')).isOk()).toBe(true);
				expect(takeOverSigning).not.toHaveBeenCalled();
				expect(pubkyData).toEqual({ dispatchNotice: undefined, dispatchReconnect: ['app'] });
			});

			it.each([
				['go when it finished an interrupted start', ok({ state: 'signing' as const, reconnect: ['app'] }), undefined],
				['stay while the account is lost', lost, 'lost'],
			])('and a revocation that went through has the button %s', async (_, answer, dispatchNotice) => {
				pubkyData = { dispatchNotice: 'lost' };
				jest.mocked(dispatchRevokeApp).mockResolvedValueOnce(ok(true));
				restore.mockResolvedValueOnce(answer);
				expect((await revokeDispatchApp('to.bitkit', 'pk:abc', 'secret')).isOk()).toBe(true);
				expect(pubkyData?.dispatchNotice).toBe(dispatchNotice);
				expect(takeOverSigning).not.toHaveBeenCalled();
			});

			it.each([
				['there is no signer here', undefined, 0],
				['Ring cannot tell', id, 1],
			])('but the button stays after a run while %s', async (_, here, asked) => {
				pubkyData = { dispatchNotice: 'lost' };
				installId.mockResolvedValue(ok(here));
				resume.mockResolvedValueOnce(ran());
				restore.mockResolvedValue(offline);
				await resumeDispatch('pk:abc', 'secret');
				expect(restore).toHaveBeenCalledTimes(asked);
				expect(pubkyData).toEqual({ dispatchNotice: 'lost' });
			});

			it('and once another one started it, that one manages the pubky', async () => {
				pubkyData = { dispatchNotice: 'lost' };
				resume.mockResolvedValueOnce(ran('dispatch-refused/other-signer: x'));
				await resumeDispatch('pk:abc', 'secret');
				expect(pubkyData?.dispatchNotice).toBe('other');
			});

			it.each([
				['also during the tap', ok({ state: 'other' as const, reconnect: [] })],
				['and this one had begun to', err<never>(new Error('dispatch-refused/other-signer: x'))],
			])('also when that one was faster than what the user started here: %s', async (_, answer) => {
				pubkyData = { dispatchNotice: 'lost' };
				restore.mockResolvedValueOnce(answer);
				const started = await restoreDispatch('pk:abc', 'secret', 'start');
				expect(takeOverSigning).not.toHaveBeenCalled();
				expect(started.isErr() && started.error).toMatchObject({
					code: 'dispatch-refused/other-signer',
					message: 'auth.dispatchRefused.other-signer',
				});
				// The page has the button to take it over.
				expect(pubkyData?.dispatchNotice).toBe('other');
			});

			it.each([
				['says so again', ok({ state: 'other' as const, reconnect: [] }), undefined],
				['cannot be asked', offline, true],
			])('and what a run finds while the tap waits for it stays, when the Dispatch %s', async (_, answer, unchecked) => {
				pubkyData = { dispatchNotice: 'lost' };
				const run = Promise.withResolvers<Awaited<ReturnType<typeof dispatchResume>>>();
				resume.mockReturnValueOnce(run.promise);
				const resumed = resumeDispatch('pk:abc', 'secret');
				await new Promise(resolve => setImmediate(resolve));
				restore.mockResolvedValueOnce(answer);
				const started = restoreDispatch('pk:abc', 'secret', 'start');
				run.resolve(ran('dispatch-refused/other-signer: x'));
				await resumed;
				expect((await started).isErr()).toBe(true);
				expect(takeOverSigning).not.toHaveBeenCalled();
				expect(pubkyData).toMatchObject({ dispatchNotice: 'other', dispatchNoticeUnchecked: unchecked });
				expect(untoldReconnects(pubkyData ?? {})).toEqual([]);
			});

			it.each([
				['this Ring signs by now', ok({ state: 'signing' as const, reconnect: ['app'] }), ['app']],
				['no app was ever connected at it', ok({ state: 'none' as const, reconnect: [] }), undefined],
			])('and needs no button when %s', async (_, answer, dispatchReconnect) => {
				pubkyData = { dispatchNotice: 'lost' };
				restore.mockResolvedValueOnce(answer);
				expect((await restoreDispatch('pk:abc', 'secret', 'start')).isOk()).toBe(true);
				expect(takeOverSigning).not.toHaveBeenCalled();
				expect(pubkyData).toEqual({ dispatchReconnect, dispatchReconnectUntold: dispatchReconnect && true });
			});

			it.each([
				'dispatch-pending/retry: offline',
				'dispatch-refused/restore: x',
			])('not while Ring cannot tell who manages the pubky: %s', async failure => {
				pubkyData = { dispatchNotice: 'lost' };
				restore.mockResolvedValueOnce(err(new Error(failure)));
				const started = await restoreDispatch('pk:abc', 'secret', 'start');
				expect(started.isErr() && started.error.message).toBe('manageInRing.failed');
				expect(takeOverSigning).not.toHaveBeenCalled();
				expect(pubkyData?.dispatchNotice).toBe('lost');
			});

			it('stays offered when an approval cannot ask the Dispatch', async () => {
				pubkyData = { dispatchNotice: 'lost' };
				installId.mockResolvedValue(ok(undefined));
				restore.mockImplementationOnce(async () => {
					// Closed now, the page still has the button.
					expect(pubkyData?.dispatchNotice).toBe('lost');
					return offline;
				});
				expect((await openDispatchStore('pk:abc', 'secret')).isErr()).toBe(true);
				expect(pubkyData?.dispatchNotice).toBe('lost');
			});

			it.each([
				'dispatch-pending/retry: offline',
				'dispatch-pending/clock: 2020',
				'dispatch-refused/restore: x',
				'dispatch-refused/account-lost: x',
			])('stays offered when Ring looks by itself, as after an import, and gets %s', async failure => {
				pubkyData = { dispatchNotice: 'lost' };
				restore.mockResolvedValueOnce(err(new Error(failure)));
				expect((await restoreDispatch('pk:abc', 'secret')).isErr()).toBe(true);
				expect(pubkyData?.dispatchNotice).toBe('lost');
			});

			it('stays offered, too, when Ring cannot open its records for that', async () => {
				pubkyData = { dispatchNotice: 'lost' };
				readEntry.mockResolvedValue({ status: 'error', locked: true, error: new Error('locked') });
				expect((await restoreDispatch('pk:abc', 'secret')).isErr()).toBe(true);
				expect(restore).not.toHaveBeenCalled();
				expect(pubkyData?.dispatchNotice).toBe('lost');
			});

			it('goes on with a take-over that was stopped, which says more', async () => {
				pubkyData = { dispatchNotice: 'takeover-failed' };
				approve.mockResolvedValueOnce(lost);
				await approveApp();
				expect(pubkyData?.dispatchNotice).toBe('takeover-failed');
			});

			describe('and has the user hear which apps that did not keep', () => {
				const signingWithout = (...reconnect: string[]) => ok({ state: 'signing' as const, reconnect });
				const untold = (data = pubkyData): string[] => untoldReconnects(data ?? {});
				const start = (confirmed?: string): Promise<Result<unknown>> =>
					restoreDispatch('pk:abc', 'secret', 'start', confirmed);
				beforeEach(() => {
					// From before: says nothing about this loss.
					pubkyData = { dispatchNotice: 'lost', dispatchReconnect: ['old.example'] };
					resume.mockResolvedValue(ran());
				});
				afterEach(() => {
					jest.mocked(flushStore).mockReset().mockImplementation(async () => undefined);
					for (const mock of [approve, restore, resume, takeOverSigning]) mock.mockReset();
				});

				it('by the names that native gives, and only those', async () => {
					restore.mockResolvedValueOnce(signingWithout('shop.example', `dispatch-app:${'y'.repeat(26)}`, 'to.bitkit'));
					expect((await start()).isOk()).toBe(true);
					expect(untold()).toEqual(['shop.example', 'to.bitkit']);
				});

				it.each([
					['a run', (): Promise<unknown> => resumeDispatch('pk:abc', 'secret')],
					['another tap', start],
					// Its app is connected again, so native doesn't name that.
					['the run after an approval', async (): Promise<void> => {
						approve.mockResolvedValueOnce(ok('done'));
						await approveApp();
						await resumeDispatch('pk:abc', 'secret');
					}],
				])('also when Ring was closed meanwhile, and %s finds it finished', async (_, goOn) => {
					let onDisk: ISetPubkyData | undefined;
					jest.mocked(flushStore).mockImplementation(async () => {
						onDisk = pubkyData;
					});
					restore.mockImplementationOnce(async () => {
						expect(onDisk).toEqual({ dispatchNotice: 'lost', dispatchReconnectUntold: true });
						expect(untold(onDisk)).toEqual([]);
						return offline;
					});
					await start();
					expect(untold()).toEqual([]);

					pubkyData = onDisk;
					restore.mockResolvedValueOnce(signingWithout('shop.example'));
					await goOn();
					expect(untold()).toEqual(['shop.example']);
				});

				it.each([
					...['retry', 'clock', 'unconfirmed'].map(code => `dispatch-pending/${code}: x`),
					...['restore', 'store', 'update-required', 'account-lost', 'other-signer', 'request', 'any'].map(
						code => `dispatch-refused/${code}: x`,
					),
					'offline',
				])('but of none after %s', async failure => {
					restore.mockResolvedValueOnce(err(new Error(failure)));
					expect((await start()).isErr()).toBe(true);
					expect(untold()).toEqual([]);
				});

				it.each([
					['another one started it', { state: 'other' as const, reconnect: [] }],
					['it had no account', { state: 'none' as const, reconnect: [] }],
					['the user has yet to agree to that', { state: 'confirm' as const, reconnect: [], lost: ['app'], survey: 's' }],
					['every app was kept', { state: 'signing' as const, reconnect: [] }],
					['native can name none', { state: 'signing' as const, reconnect: ['dispatch-app:x'] }],
				])('nor when %s', async (_, answer) => {
					restore.mockResolvedValueOnce(ok(answer));
					await start();
					expect(untold()).toEqual([]);
				});

				it.each([
					['they said "Not now" to losing some', { state: 'confirm' as const, reconnect: [], lost: ['app'], survey: 's' }, 'lost'],
					['native could not name those', { state: 'confirm' as const, reconnect: [], lost: ['dispatch-app:x'], survey: 's' }, 'lost'],
					['another one started it', { state: 'other' as const, reconnect: [] }, 'other'],
				])('nor of an earlier loss that a later restore names, when %s', async (_, answer, dispatchNotice) => {
					const flushed: unknown[] = [];
					restore.mockResolvedValueOnce(ok(answer));
					jest.mocked(flushStore).mockImplementation(async () => {
						flushed.push(pubkyData?.dispatchReconnectUntold);
					});
					await start();
					expect(pubkyData).toMatchObject({ dispatchNotice, dispatchReconnectUntold: undefined });
					// What is saved while they are asked is without it, too.
					expect(flushed).toEqual(answer.state === 'confirm' && answer.lost[0] === 'app' ? [true, undefined] : [true]);

					restore.mockResolvedValueOnce(signingWithout('old.example'));
					expect((await restoreDispatch('pk:abc', 'secret')).isOk()).toBe(true);
					expect(pubkyData?.dispatchReconnect).toEqual(['old.example']);
					expect(untold()).toEqual([]);
				});

				it('nor when a run finds that another one started it, also when Ring thought so already', async () => {
					restore.mockResolvedValueOnce(offline);
					await start();
					expect(pubkyData?.dispatchReconnectUntold).toBe(true);
					resume.mockResolvedValueOnce(ran('dispatch-refused/other-signer: x'));
					await resumeDispatch('pk:abc', 'secret');
					expect(pubkyData).toMatchObject({ dispatchNotice: 'other', dispatchReconnectUntold: undefined });

					// The button was still on the screen.
					restore.mockResolvedValueOnce(ok({ state: 'other', reconnect: [] }));
					await start();
					expect(pubkyData).toMatchObject({ dispatchNotice: 'other', dispatchReconnectUntold: undefined });
				});

				it('nor of those that they agreed to lose', async () => {
					restore.mockResolvedValueOnce(ok({ state: 'confirm', reconnect: [], lost: ['app'], survey: 's' }));
					await start();
					restore.mockResolvedValueOnce(signingWithout('app'));
					expect((await start('s')).isOk()).toBe(true);
					expect(pubkyData?.dispatchReconnect).toEqual(['app']);
					expect(untold()).toEqual([]);
				});

				it('nor after a take-over, also when a start had failed before', async () => {
					restore.mockResolvedValueOnce(offline);
					await start();
					pubkyData = { ...pubkyData, dispatchNotice: 'other' };
					takeOverSigning.mockResolvedValueOnce(ok({ state: 'confirm', reconnect: [], lost: ['app'], survey: 's' }));
					await restoreDispatch('pk:abc', 'secret', 'takeOver');
					takeOverSigning.mockResolvedValueOnce(signingWithout('app'));
					expect((await restoreDispatch('pk:abc', 'secret', 'takeOver', 's')).isOk()).toBe(true);
					expect(pubkyData?.dispatchReconnect).toEqual(['app']);
					expect(untold()).toEqual([]);
				});

				it('nor when Ring restored the signer by itself', async () => {
					pubkyData = { dispatchNotice: 'retry' };
					restore.mockResolvedValueOnce(signingWithout('app'));
					expect((await restoreDispatch('pk:abc', 'secret')).isOk()).toBe(true);
					expect(pubkyData?.dispatchReconnect).toEqual(['app']);
					expect(untold()).toEqual([]);
				});

				it('and not of one that they connected again meanwhile', async () => {
					const kept = (outcome: DispatchResumedApproval['outcome']): DispatchResumedApproval =>
						approvalThat(outcome, null, `${outcome}.example`);
					const outcomes = [kept('completed'), kept('pending'), kept('unconfirmed'), kept('dropped')];
					restore.mockResolvedValueOnce(
						signingWithout('new.example', ...outcomes.map(({ clientId }) => clientId)),
					);
					await start();
					approve.mockResolvedValueOnce(ok('done'));
					await approveDispatchEnrollment(
						'pubkyauth://x',
						'pk:abc',
						'secret',
						{ dir: '/d', key: 'k' },
						{ clientId: 'new.example' } as DispatchEnrollmentReview,
					);
					expect(untold()).toEqual(outcomes.map(({ clientId }) => clientId));

					resume.mockResolvedValueOnce(ran(null, ...outcomes));
					await resumeDispatch('pk:abc', 'secret');
					expect(untold()).toEqual(['pending.example', 'unconfirmed.example', 'dropped.example']);
				});

				it('and once: the same names in a later answer say nothing new', async () => {
					installId.mockResolvedValue(err(new Error('locked')));
					restore.mockResolvedValue(signingWithout('app'));
					await start();
					expect(untold()).toEqual(['app']);
					// The next run asks again, as the signer's ID couldn't be kept.
					expect(pubkyData?.dispatchNotice).toBe('retry');
					setPubkyDataInStore('pk:abc', { dispatchReconnectUntold: undefined });
					await resumeDispatch('pk:abc', 'secret');
					expect(restore).toHaveBeenCalledTimes(2);
					expect(pubkyData?.dispatchReconnect).toEqual(['app']);
					expect(untold()).toEqual([]);
				});
			});
		});

		it('also when an approval that waited for the take-over is refused after it failed', async () => {
			const taking = Promise.withResolvers<Awaited<ReturnType<typeof dispatchTakeOverSigning>>>();
			takeOverSigning.mockReturnValueOnce(taking.promise);
			const taken = restoreDispatch('pk:abc', 'secret', 'takeOver');
			await new Promise(resolve => setImmediate(resolve));
			approve.mockResolvedValueOnce(err(new Error('dispatch-refused/other-signer: another')));
			const approved = approveDispatchEnrollment(
				'pubkyauth://x',
				'pk:abc',
				'secret',
				{ dir: '/d', key: 'k' },
				{} as DispatchEnrollmentReview,
			);
			taking.resolve(err(new Error('dispatch-pending/retry: offline')));
			expect((await taken).isErr()).toBe(true);
			expect((await approved).isErr()).toBe(true);
			expect(pubkyData?.dispatchNotice).toBe('takeover-failed');

			restore.mockResolvedValueOnce(ok({ state: 'signing', reconnect: [] }));
			resume.mockResolvedValue(ran());
			expect((await resumeDispatch('pk:abc', 'secret')).isOk()).toBe(true);
			expect(restore).toHaveBeenCalledTimes(1);
			expect(takeOverSigning).toHaveBeenCalledTimes(1);
		});

		it('and leaves a stopped take-over for later when only a sign-in asks', async () => {
			pubkyData = { dispatchNotice: 'takeover-failed' };
			restore.mockResolvedValue(ok({ state: 'other', reconnect: [] }));
			expect((await restoreDispatch('pk:abc', 'secret')).isOk()).toBe(true);
			expect(restore).not.toHaveBeenCalled();
			expect(pubkyData?.dispatchNotice).toBe('takeover-failed');
		});

		it('never for a pubky deleted or wiped meanwhile, and makes no store key for it', async () => {
			entries.clear();
			pubkyData = undefined;
			expect((await restoreDispatch('pk:abc', 'secret')).isErr()).toBe(true);
			expect((await openDispatchStore('pk:abc', 'secret')).isErr()).toBe(true);
			expect(restore).not.toHaveBeenCalled();
			expect([...entries.keys()]).toEqual([]);
		});

		describe('while the ID kept from before cannot be read', () => {
			beforeEach(() => {
				pubkyData = { dispatchNotice: 'retry' };
				readEntry.mockImplementation(async ({ key }: { key: string }) =>
					key === saved.key ? { status: 'error' } : { status: 'found', value: 'k' },
				);
			});

			it('when the Dispatch names the signer whose records are here', async () => {
				restore.mockResolvedValueOnce(ok({ state: 'signing', reconnect: [] }));
				expect((await restoreDispatch('pk:abc', 'secret')).isOk()).toBe(true);
				expect(restore.mock.calls).toEqual([['secret', expect.any(String), 'k', undefined, undefined, false]]);
				expect(pubkyData?.dispatchNotice).toBeUndefined();
			});

			it.each([
				['answers', ok({ state: 'other', reconnect: [] })],
				['refuses', err<never>(new Error('dispatch-refused/other-signer: x'))],
			])('but never says that another one manages the pubky when native %s so', async (_, answer) => {
				restore.mockResolvedValueOnce(answer as Awaited<ReturnType<typeof dispatchRestore>>);
				const restored = await restoreDispatch('pk:abc', 'secret');
				expect(restored.isErr() && restored.error.message).toBe('auth.dispatchNotReady');
				// It may be the one kept from before.
				expect(pubkyData?.dispatchNotice).toBe('retry');
			});
		});

		it('before an approval that finds no signer here, and only then', async () => {
			expect((await openDispatchStore('pk:abc', 'secret')).isOk()).toBe(true);
			expect(restore).not.toHaveBeenCalled();

			installId.mockResolvedValue(ok(undefined));
			entries.set(saved.key, id);
			restore.mockResolvedValueOnce(ok({ state: 'signing', reconnect: [] }));
			const opened = await openDispatchStore('pk:abc', 'secret');
			expect(opened.isOk() && opened.value.key).toBe('k');
			expect(restore.mock.calls).toEqual([restoreOnly]);

			restore.mockResolvedValueOnce(ok({ state: 'other', reconnect: [] }));
			const refused = await openDispatchStore('pk:abc', 'secret');
			expect(refused.isErr() && refused.error).toMatchObject({ code: 'dispatch-refused/other-signer' });
			// Not approved and not kept: the app that asked gets no code that says so.
			restore.mockResolvedValueOnce(err(new Error('dispatch-pending/retry: offline')));
			const offline = await openDispatchStore('pk:abc', 'secret');
			expect(offline.isErr() && offline.error).not.toHaveProperty('code');
		});

		it('before an approval once a run that began meanwhile is over', async () => {
			const signing = ok({ state: 'signing' as const, reconnect: [] });
			const run = Promise.withResolvers<typeof signing>();
			restore.mockResolvedValue(signing).mockReturnValueOnce(run.promise);
			installId.mockResolvedValue(ok(undefined)).mockImplementationOnce(async () => {
				restoreDispatch('pk:abc', 'secret');
				return ok(undefined);
			});
			const wait = jest.fn(() => dispatchTurn('pk:abc'));
			const opened = openDispatchStore('pk:abc', 'secret', wait);
			await new Promise(resolve => setImmediate(resolve));
			expect(wait).toHaveBeenCalledTimes(1);
			expect(restore).toHaveBeenCalledTimes(1);
			run.resolve(signing);
			expect((await opened).isOk()).toBe(true);
			expect(restore).toHaveBeenCalledTimes(2);

			// With none to wait for, the approval gets no more time.
			expect((await openDispatchStore('pk:abc', 'secret', wait)).isOk()).toBe(true);
			expect(restore).toHaveBeenCalledTimes(3);
			expect(wait).toHaveBeenCalledTimes(1);

			installId.mockResolvedValue(ok(id));
			const waitForSigner = jest.fn();
			await openDispatchStore('pk:abc', 'secret', waitForSigner);
			expect(waitForSigner).not.toHaveBeenCalled();
		});

		it('one at a time, before an approval, and before a wipe', async () => {
			const steps: string[] = [];
			let finish: () => void = () => undefined;
			restore.mockImplementationOnce(async () => {
				await new Promise<void>(resolve => {
					finish = resolve;
				});
				steps.push('first');
				return ok({ state: 'signing', reconnect: [] });
			});
			restore.mockImplementationOnce(async () => {
				steps.push('second');
				return ok({ state: 'none', reconnect: [] });
			});
			const all = [
				restoreDispatch('pk:abc', 'secret'),
				restoreDispatch('pk:abc', 'secret'),
				openDispatchStore('pk:abc', 'secret').then(() => steps.push('opened')),
			];
			await new Promise(resolve => setImmediate(resolve));
			const wipe = wipeDispatchStore(async () => {
				steps.push('wiped');
				pubkyData = undefined;
				return ok(true);
			});
			await new Promise(resolve => setImmediate(resolve));
			expect(steps).toEqual([]);
			finish();
			await Promise.all([...all, wipe]);
			// The second one waited behind the wipe, and its pubky is gone.
			expect(steps).toEqual(['first', 'wiped', 'opened']);
			expect(restore).toHaveBeenCalledTimes(1);
		});
	});

	it('never changes how the call went', async () => {
		resume.mockResolvedValue(ran());
		installId.mockRejectedValue(new Error('no such call'));
		const resumed = await resumeDispatch('pk:abc', 'secret');
		expect(resumed.isOk() && resumed.value).toBe(true);
		expect(setValue).not.toHaveBeenCalled();
	});
});

it('keeps native details off the screen', async () => {
	readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
	review.mockResolvedValue(err(new Error('sqlite: unable to open /data/user/0/app.pubkyring/store')));

	const res = await reviewDispatchEnrollment('pubkyauth://x', 'pk');

	expect(res.isErr() && res.error.message).toBe('auth.dispatchRefused.any');
});

it('counts neither a revocation the Dispatch has yet to take nor a refused one as revoked', async () => {
	readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
	// The Dispatch honors the app's certificate until it takes the revocation.
	revoke.mockResolvedValueOnce(err(new Error('dispatch-pending/retry: offline')));
	expect((await revokeDispatchApp('to.bitkit', 'pk', 'secret')).isErr()).toBe(true);
	revoke.mockResolvedValueOnce(err(new Error('dispatch-refused/request: no')));
	expect((await revokeDispatchApp('to.bitkit', 'pk', 'secret')).isErr()).toBe(true);
	// With nothing else under way, another try right after wouldn't help.
	expect(revoke).toHaveBeenCalledTimes(2);
});

describe('an app whose revocation the Dispatch has yet to take', () => {
	const listed = async (): Promise<string[]> => (await enrolledDispatchApps('pk')).apps;
	const revokeShop = (): Promise<Result<boolean>> => revokeDispatchApp('shop.example', 'pk', 'secret');
	const offline = err<boolean>(new Error('dispatch-pending/retry: offline'));

	beforeEach(() => {
		readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
		// Native doesn't list an app from the moment its revocation is recorded.
		jest.mocked(dispatchEnrolledApps).mockResolvedValue(ok(['to.bitkit']));
		enrolled.mockResolvedValue(ok(true));
		revoke.mockResolvedValue(offline);
	});

	it('stays listed until a run sent it', async () => {
		await revokeShop();
		expect(await listed()).toEqual(['to.bitkit', 'shop.example']);
		expect(enrolled.mock.calls).toEqual([['shop.example', 'pk', expect.any(String), 'a'.repeat(64)]]);

		enrolled.mockResolvedValue(ok(false));
		expect(await listed()).toEqual(['to.bitkit']);
		expect(pubkyData?.dispatchRevoking).toEqual([]);
	});

	it('stays listed until another try goes through', async () => {
		await revokeShop();
		await revokeShop();
		expect(pubkyData?.dispatchRevoking).toEqual(['shop.example']);
		revoke.mockResolvedValue(ok(true));
		await revokeShop();
		expect(await listed()).toEqual(['to.bitkit']);
		expect(enrolled).not.toHaveBeenCalled();
	});

	it('is listed also when Ring was closed before the answer', async () => {
		const answer = Promise.withResolvers<Awaited<ReturnType<typeof dispatchRevokeApp>>>();
		revoke.mockReturnValueOnce(answer.promise);
		const revoked = revokeShop();
		await new Promise(setImmediate);
		const apps = await listed();
		answer.resolve(offline);
		await revoked;
		expect(apps).toEqual(['to.bitkit', 'shop.example']);
	});

	it('stays listed, as do the others, when Ring cannot check it', async () => {
		await revokeShop();
		enrolled.mockResolvedValue(err(new Error('signer store: busy')));
		// The list then says that it may not be complete.
		expect(await enrolledDispatchApps('pk')).toEqual({ apps: ['to.bitkit', 'shop.example'], isComplete: false });
		expect(pubkyData?.dispatchRevoking).toEqual(['shop.example']);
	});

	describe('can give itself access until then', () => {
		const store = { dir: '/d', key: 'k' };
		const list = jest.mocked(listAuthorizedGrants);
		const access = (grant_id: string, data: Partial<GrantInfo> = {}): GrantInfo => ({
			...{ grant_id, client_id: 'shop.example', capabilities: '/pub/:rw', issued_at: 1, expires_at: 2, ...data },
		});
		const noted = (...grantIds: string[]): object[] => [{ clientId: 'shop.example', grantIds }];
		const approveShop = (): Promise<Result<string>> =>
			approveDispatchEnrollment('pubkyauth://x', 'pk', 'secret', store, {
				clientId: 'shop.example',
			} as DispatchEnrollmentReview);
		let isOpen = true;
		const run = async (answer = ran()): Promise<void> => {
			resume.mockImplementationOnce(async () => {
				isOpen = !!(answer.isOk() && answer.value.due);
				return answer;
			});
			await resumeDispatch('pk', 'secret');
			await listed();
		};
		beforeEach(() => {
			isOpen = true;
			enrolled.mockImplementation(async (clientId: string) => ok(clientId === 'shop.example' && isOpen));
			approve.mockResolvedValue(ok(undefined));
			resume.mockReset().mockResolvedValue(ran());
			list.mockReset().mockResolvedValue(ok({ grants: [access('own')], sessionId: 'session' }));
		});

		it('which is noted right before a run sends the revocation, and only its own sign-ins', async () => {
			await revokeShop();
			const others = [
				access('longer', { client_id: 'shop.example.org' }),
				access('child', { kind: 'child', parent_id: 'suite' }),
				access('suite', { kind: 'parent' }),
			];
			list.mockResolvedValue(ok({ grants: [...others, access('own'), access('own-2')], sessionId: 'session' }));
			expect(settledRevocations('pk')).toEqual([]);
			await run();
			expect(list).toHaveBeenCalledTimes(1);
			const [[listedAt], [sentAt]] = [list, resume].map(call => call.mock.invocationCallOrder);
			expect(listedAt).toBeLessThan(sentAt);
			expect(settledRevocations('pk')).toEqual(noted('own', 'own-2'));
			forgetRevokedApp('pk', 'shop.example');
			expect(settledRevocations('pk')).toEqual([]);
			// No other run looks for anything.
			await run();
			expect(list).toHaveBeenCalledTimes(1);
		});

		it('which is saved before the run, as Ring can be closed once the Dispatch took the revocation', async () => {
			await revokeShop();
			const saved = Promise.withResolvers<undefined>();
			jest.mocked(flushStore).mockReturnValueOnce(saved.promise);
			const sent = resumeDispatch('pk', 'secret');
			await new Promise(setImmediate);
			await new Promise(setImmediate);
			const before = [pubkyData?.dispatchRevokedApps, resume.mock.calls.length];
			saved.resolve(undefined);
			await sent;
			expect(before).toEqual([noted('own'), 0]);
			expect(resume).toHaveBeenCalledTimes(1);
		});

		it.each(['signer store: busy', 'dispatch-refused/store: x'])(
			'which stays noted when the user tries again, and that is not kept: %s',
			async failure => {
				await revokeShop();
				await run(ran('dispatch-pending/retry: offline'));
				revoke.mockResolvedValueOnce(err(new Error(failure)));
				await revokeShop();
				expect(pubkyData?.dispatchRevokedApps).toEqual(noted('own'));
				await run();
				expect(settledRevocations('pk')).toEqual(noted('own'));
			},
		);

		it('until the last run before the Dispatch takes it', async () => {
			await revokeShop();
			await run(ran('dispatch-pending/retry: offline'));
			expect(settledRevocations('pk')).toEqual([]);
			list.mockResolvedValue(ok({ grants: [access('newer')], sessionId: 'session' }));
			await run();
			expect(settledRevocations('pk')).toEqual(noted('newer'));
		});

		it('but what it has after the Dispatch took it can be from the user, on another phone or with a passkey', async () => {
			await revokeShop();
			await resumeDispatch('pk', 'secret');
			// Ring was closed before it saw that. The next run sends nothing.
			isOpen = false;
			list.mockResolvedValue(ok({ grants: [access('own'), access('given')], sessionId: 'session' }));
			await run();
			expect(settledRevocations('pk')).toEqual(noted('own'));
		});

		it.each<[string, () => unknown]>([
			['the Homeserver cannot be reached', () => list.mockResolvedValue(err('offline'))],
			['the Homeserver fails', () => list.mockRejectedValue(new Error('offline'))],
			['native names an app only by its App ID', () => enrolled.mockResolvedValue(ok(true))],
			['native cannot tell', () => enrolled.mockResolvedValue(err('busy'))],
			['the user approves it meanwhile', () => list.mockImplementation(async () => {
				(await allowRevokedApp('pk', 'shop.example'))(false);
				return ok({ grants: [access('given')], sessionId: 'session' });
			})],
		])('which stays when %s', async (_, change) => {
			await revokeShop();
			change();
			await resumeDispatch('pk', 'secret');
			expect(resume).toHaveBeenCalledTimes(1);
			expect((pubkyData?.dispatchRevokedApps ?? []).flatMap(app => app.grantIds)).toEqual([]);
		});

		it('without holding up the run for more than 5 seconds', async () => {
			await revokeShop();
			const answer = Promise.withResolvers<Awaited<ReturnType<typeof listAuthorizedGrants>>>();
			list.mockReturnValue(answer.promise);
			const sent = resumeDispatch('pk', 'secret');
			await new Promise(setImmediate);
			expect(resume).not.toHaveBeenCalled();
			jest.advanceTimersByTime(5000);
			await sent;
			expect(resume).toHaveBeenCalledTimes(1);
			// A late answer can have what the user gave it.
			answer.resolve(ok({ grants: [access('given')], sessionId: 'session' }));
			await new Promise(setImmediate);
			expect(pubkyData?.dispatchRevokedApps).toEqual(noted());
		});

		it('which is noted from the start, in case Ring is closed', async () => {
			const answer = Promise.withResolvers<Awaited<ReturnType<typeof dispatchRevokeApp>>>();
			revoke.mockReturnValueOnce(answer.promise);
			const revoked = revokeShop();
			await new Promise(setImmediate);
			const before = pubkyData?.dispatchRevokedApps;
			answer.resolve(ok(true));
			await revoked;
			expect([before, pubkyData?.dispatchRevokedApps]).toEqual([noted(), []]);
		});

		it('but is not noted when the revocation was not kept, or is up to another signer', async () => {
			revoke.mockResolvedValue(err(new Error('signer store: busy')));
			await revokeShop();
			expect(pubkyData?.dispatchRevokedApps).toEqual([]);
			revoke.mockResolvedValue(err(new Error('dispatch-refused/other-signer: x')));
			await revokeShop();
			expect(pubkyData?.dispatchNotice).toBe('other');
			expect(pubkyData?.dispatchRevokedApps ?? []).toEqual([]);
			// The app may have been approved there. Not even in case Ring is closed.
			const answer = Promise.withResolvers<Awaited<ReturnType<typeof dispatchRevokeApp>>>();
			revoke.mockReturnValueOnce(answer.promise);
			const revoked = revokeShop();
			await new Promise(setImmediate);
			const before = pubkyData?.dispatchRevokedApps ?? [];
			answer.resolve(offline);
			await revoked;
			expect([before, pubkyData?.dispatchRevokedApps ?? []]).toEqual([[], []]);
		});

		it('is no longer noted once a run finds another signer', async () => {
			await revokeShop();
			await run(ran('dispatch-refused/other-signer: x'));
			expect(pubkyData?.dispatchNotice).toBe('other');
			expect(pubkyData?.dispatchRevokedApps).toBeUndefined();
		});

		it.each([
			['approves the app anew', ok(undefined), []],
			['approves it anew, which Ring keeps for later', err(new Error('dispatch-pending/retry: offline')), []],
			['approves it anew, which fails in a way that can leave it something', err(new Error('closed')), []],
			// Native does that while the revocation is open.
			['could not approve it anew', err(new Error('dispatch-refused/request: revoking')), noted('own')],
			['is refused for the Dispatch it named', err(new Error('dispatch-refused/origin: moved')), noted('own')],
		])('unless the user %s', async (_, answer, left) => {
			await revokeShop();
			await run(ran('dispatch-pending/retry: offline'));
			const saved = Promise.withResolvers<undefined>();
			jest.mocked(flushStore).mockReturnValueOnce(saved.promise);
			approve.mockResolvedValueOnce(answer);
			const approved = approveShop();
			await new Promise(setImmediate);
			// Nothing that this approval gives the app may go, also when Ring is closed right after it.
			const before = [pubkyData?.dispatchRevokedApps, approve.mock.calls.length];
			saved.resolve(undefined);
			await approved;
			expect(before).toEqual([[], 0]);
			expect(approve).toHaveBeenCalledTimes(1);
			expect(pubkyData?.dispatchRevokedApps).toEqual(left);
		});

		it.each<[string, boolean, 'before' | 'after', boolean]>([
			['failed before it signed, before the refusal', true, 'before', true],
			['failed before it signed, after the refusal', true, 'after', true],
			['may have given the app something before the refusal', false, 'before', false],
			['may have given the app something after the refusal', false, 'after', false],
		])('with another sign-in of the app that %s', async (_, isGivenNothing, when, isBack) => {
			await revokeShop();
			await run(ran('dispatch-pending/retry: offline'));
			let endOther = (): void => undefined;
			approve.mockImplementationOnce(async () => {
				const end = await allowRevokedApp('pk', 'shop.example');
				endOther = () => end(isGivenNothing);
				if (when === 'before') endOther();
				return err(new Error('dispatch-refused/request: x'));
			});
			await approveShop();
			if (when === 'after') {
				// Not while the other one still runs.
				expect(pubkyData?.dispatchRevokedApps).toEqual([]);
				endOther();
			}
			expect(pubkyData?.dispatchRevokedApps).toEqual(isBack ? noted('own') : []);
		});

		it.each<[string, DispatchNotice | undefined]>([
			['still manages it', undefined],
			['no longer does', 'retry'],
		])('which is not noted again after another signer took over and %s', async (_, later) => {
			await revokeShop();
			const end = await allowRevokedApp('pk', 'shop.example');
			noteStopped('pk', 'other');
			if (later) pubkyData = { ...pubkyData, dispatchNotice: later };
			end(true);
			expect(pubkyData?.dispatchRevokedApps ?? []).toEqual([]);
		});

		it.each([
			['that the user never revoked', async () => {}],
			['whose revocation was taken at once', async () => {
				revoke.mockResolvedValueOnce(ok(true));
				await revokeShop();
			}],
			['whose kept revocation went through', async () => {
				await revokeShop();
				await run();
			}],
			['that another one manages now', async () => {
				await revokeShop();
				approve.mockImplementationOnce(async () => {
					noteStopped('pk', 'other');
					return err(new Error('dispatch-refused/request: changed'));
				});
			}],
		])('which a refused request of an app does not bring back: one %s', async (_, before) => {
			approve.mockResolvedValue(err(new Error('dispatch-refused/request: changed')));
			await before();
			await approveShop();
			expect(pubkyData?.dispatchRevokedApps ?? []).toEqual([]);
		});

		it('is not noted again when the user approves the app anew while the revocation still runs', async () => {
			const answer = Promise.withResolvers<Awaited<ReturnType<typeof dispatchRevokeApp>>>();
			revoke.mockReturnValueOnce(answer.promise);
			const revoked = revokeShop();
			await new Promise(setImmediate);
			const approved = approveShop();
			answer.resolve(offline);
			await Promise.all([revoked, approved]);
			expect(pubkyData?.dispatchRevokedApps).toEqual([]);
		});
	});

	describe('while native cannot tell, as an app without a known client ID is listed', () => {
		const unnamed = 'dispatch-app:yyyyyyyyyyyyyyyyyyyyyyyyyy';
		beforeEach(() => {
			// It then says "enrolled" for every app.
			enrolled.mockResolvedValue(ok(true));
			jest.mocked(dispatchEnrolledApps).mockResolvedValue(ok(['to.bitkit', unnamed]));
			resume.mockReset().mockResolvedValue(ran());
		});

		it('stays listed until a run went through', async () => {
			await revokeShop();
			resume.mockResolvedValueOnce(ran('dispatch-pending/retry: offline'));
			await resumeDispatch('pk', 'secret');
			expect(await listed()).toEqual(['to.bitkit', unnamed, 'shop.example']);
			await resumeDispatch('pk', 'secret');
			expect(await listed()).toEqual(['to.bitkit', unnamed]);
		});

		it('is done when the run after a busy signer went through', async () => {
			const run = Promise.withResolvers<Awaited<ReturnType<typeof dispatchResume>>>();
			resume.mockReturnValueOnce(run.promise);
			const resumed = resumeDispatch('pk', 'secret');
			await new Promise(setImmediate);
			const revoked = revokeShop();
			run.resolve(ran());
			await resumed;
			expect((await revoked).isOk()).toBe(true);
			expect(await listed()).toEqual(['to.bitkit', unnamed]);
		});

		it('stays listed when it failed after a run that began before it was kept', async () => {
			// A run started while this one is only noted: it can't send it.
			const saving = Promise.withResolvers<void>();
			jest.mocked(flushStore).mockReturnValueOnce(saving.promise);
			const revoked = revokeShop();
			await resumeDispatch('pk', 'secret').finally(saving.resolve);
			expect((await revoked).isErr()).toBe(true);
			expect(await listed()).toEqual(['to.bitkit', unnamed, 'shop.example']);
		});
	});

	it('is listed also when Ring cannot read which others are approved', async () => {
		await revokeShop();
		jest.mocked(dispatchEnrolledApps).mockResolvedValue(err(new Error('signer store: busy')));
		expect(await enrolledDispatchApps('pk')).toEqual({ apps: ['shop.example'], isComplete: false });
	});
});

it.each([
	['dispatch-pending/retry: offline', true],
	['dispatch-pending/clock: 2020', true],
	['dispatch-refused/other-signer: x', true],
	['dispatch-refused/restore: signer: the Dispatch went back to an older version', true],
	["the client's apps aren't known: offline", false],
	['dispatch-refused/store: the records cannot be read', false],
	['dispatch-refused/update-required: newer records', true],
])('knows whether a revocation is kept for later: %s', (failure, isKept) => {
	expect(isRevocationKept(new Error(failure))).toBe(isKept);
});

describe('the periodic run', () => {
	const HOUR = 60 * 60 * 1000;
	const readKey = jest.fn();
	let now = Date.now();
	const runIfDue = (): Promise<boolean> => resumeDispatchIfDue('pk:due', readKey);
	const runForList = (): Promise<boolean> => resumeDispatchIfDue('pk:due', readKey, true);

	beforeEach(() => {
		// A day later each time: no run of an earlier test counts.
		now += 24 * HOUR;
		jest.spyOn(Date, 'now').mockImplementation(() => now);
		readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
		readKey.mockResolvedValue(ok('secret'));
		resume.mockResolvedValue(ran());
		// An earlier test leaves an answer unused.
		restore.mockReset();
		restore.mockResolvedValue(ok({ state: 'none', reconnect: [] }));
	});
	afterEach(() => {
		jest.mocked(Date.now).mockRestore();
	});

	it('comes once an hour, and reads no key in between', async () => {
		await runIfDue();
		expect(readKey.mock.calls).toEqual([['pk:due']]);
		expect(resume.mock.calls).toEqual([['secret', expect.any(String), 'a'.repeat(64)]]);
		now += HOUR - 1;
		await runIfDue();
		expect(readKey).toHaveBeenCalledTimes(1);
		now += 1;
		await runIfDue();
		expect(resume).toHaveBeenCalledTimes(2);
		// The clock was set back.
		now -= 2 * HOUR;
		await runIfDue();
		expect(resume).toHaveBeenCalledTimes(3);
	});

	it('says whether there was one, also when it failed', async () => {
		readKey.mockResolvedValueOnce(err('locked'));
		expect(await runIfDue()).toBe(false);
		// Native drops the apps that left before it answers with an approval's failure.
		resume.mockResolvedValueOnce(ran('dispatch-pending/retry: offline'));
		expect(await runIfDue()).toBe(true);
		expect(await runIfDue()).toBe(true);
		// Not due.
		expect(await runIfDue()).toBe(false);
	});

	it('finds out the next time Ring is opened that a revocation was kept because the account is lost', async () => {
		await runIfDue();
		// What native answers then.
		revoke.mockResolvedValueOnce(err(new Error('dispatch-pending/retry: the account is lost')));
		await revokeNow();
		resume.mockResolvedValue(ran('dispatch-refused/account-lost: x'));
		expect(await runIfDue()).toBe(true);
		expect(pubkyData?.dispatchNotice).toBe('lost');
		// And after a pause each time after that, also when the hour is over.
		expect(await runIfDue()).toBe(false);
		now += 15_000;
		expect(await runIfDue()).toBe(true);
		now += 2 * HOUR;
		expect(await runIfDue()).toBe(true);
		// What is kept since then doesn't wait for it.
		revoke.mockResolvedValueOnce(err(new Error('dispatch-pending/retry: the account is lost')));
		await revokeNow();
		expect(await runIfDue()).toBe(true);
	});

	it('comes again after a short pause while Ring could not tell whether the lost account started again', async () => {
		pubkyData = { dispatchNotice: 'lost' };
		installId.mockResolvedValue(ok('f'.repeat(64)));
		restore.mockResolvedValueOnce(err(new Error('dispatch-pending/retry: offline')));
		await runIfDue();
		expect(pubkyData?.dispatchNotice).toBe('lost');
		restore.mockResolvedValue(ok({ state: 'signing', reconnect: [] }));
		now += 14_999;
		expect(await runIfDue()).toBe(false);
		now += 1;
		expect(await runIfDue()).toBe(true);
		expect(pubkyData?.dispatchNotice).toBeUndefined();
	});

	describe('for a list of apps that is shown', () => {
		it('comes after a short pause, whatever was kept', async () => {
			expect(await runForList()).toBe(true);
			approve.mockResolvedValueOnce(err(new Error('dispatch-pending/retry: offline')));
			await approveNow();
			now += 14_999;
			expect(await runForList()).toBe(false);
			now += 1;
			expect(await runForList()).toBe(true);
			expect(resume).toHaveBeenCalledTimes(2);
		});

		it('says so of one that went through since the list was asked for, and starts none', async () => {
			const ended = endedDispatchRuns('pk:due');
			await resumeDispatch('pk:due', 'secret');
			expect(await resumeDispatchIfDue('pk:due', readKey, true, ended)).toBe(true);
			expect(readKey).not.toHaveBeenCalled();
			expect(resume).toHaveBeenCalledTimes(1);
		});

		it('counts for the hour, too', async () => {
			await runForList();
			now += HOUR - 1;
			expect(await runIfDue()).toBe(false);
		});

		it('leaves alone a pubky that another app or phone manages', async () => {
			pubkyData = { dispatchNotice: 'other' };
			expect(await runForList()).toBe(false);
			expect(readKey).not.toHaveBeenCalled();
		});
	});

	it('comes again after a short pause, not after an hour, until the new signer ID is saved', async () => {
		installId.mockResolvedValue(ok('cd'.repeat(16)));
		setValue.mockResolvedValue(err('locked'));
		restore.mockResolvedValue(ok({ state: 'signing', reconnect: [] }));
		// This run finishes a take-over.
		pubkyData = { dispatchNotice: 'other' };
		expect((await resumeDispatch('pk:due', 'secret')).isOk()).toBe(true);
		expect(pubkyData?.dispatchNotice).toBe('retry');
		for (const run of [runIfDue, runForList, runIfDue]) {
			now += 14_999;
			expect(await run()).toBe(false);
			now += 1;
			expect(await run()).toBe(true);
			expect(pubkyData?.dispatchNotice).toBe('retry');
			// Opening Ring with the list shown asks for both.
			expect([await runIfDue(), await runForList()]).toEqual([false, false]);
		}
		expect(resume).toHaveBeenCalledTimes(4);

		setValue.mockResolvedValue(ok('saved'));
		now += 15_000;
		expect(await runIfDue()).toBe(true);
		expect(pubkyData?.dispatchNotice).toBeUndefined();
		now += HOUR - 1;
		expect(await runIfDue()).toBe(false);
	});

	const approveNow = (clientId = 'shop.example', appId = `id of ${clientId}`): Promise<Result<string>> => {
		const shown = { appId, clientId } as DispatchEnrollmentReview;
		return approveDispatchEnrollment('pubkyauth://x', 'pk:due', 'secret', { dir: '/d', key: 'k' }, shown);
	};
	const revokeNow = (): Promise<unknown> => revokeDispatchApp('to.bitkit', 'pk:due', 'secret');

	it.each([
		['an approval', approve, approveNow],
		['a revocation', revoke, revokeNow],
	])('comes each time within the hour after %s was kept', async (_, native, ask) => {
		await runIfDue();
		native.mockResolvedValueOnce(err(new Error('dispatch-pending/retry: offline')));
		await ask();
		await runIfDue();
		now += HOUR - 1;
		// The run before went through, and may have left it open.
		await runIfDue();
		expect(resume).toHaveBeenCalledTimes(3);
		now += 1;
		await runIfDue();
		expect(resume).toHaveBeenCalledTimes(3);
	});

	it('comes each time within the hour also when Ring was closed since an approval was kept', async () => {
		approve.mockResolvedValueOnce(err(new Error('dispatch-pending/retry: offline')));
		await approveNow();
		// Another pubky with the same saved data: after a restart nothing but that is left.
		await resumeDispatchIfDue('pk:restarted', readKey);
		// Native leaves the approval for later while the relay asks for a pause, and says ok.
		await resumeDispatchIfDue('pk:restarted', readKey);
		expect(resume).toHaveBeenCalledTimes(2);
	});

	it.each([
		['an approval was refused', approve, approveNow, 'dispatch-refused/request: no'],
		['a revocation was refused', revoke, revokeNow, 'dispatch-refused/request: no'],
		// No run can tell whether the app got it.
		['an approval stayed unconfirmed', approve, approveNow, 'dispatch-pending/unconfirmed: x'],
	])('still comes once an hour after %s', async (_, native, ask, answer) => {
		await runIfDue();
		native.mockResolvedValueOnce(err(new Error(answer)));
		await ask();
		await runIfDue();
		expect(resume).toHaveBeenCalledTimes(1);
	});

	it.each<[string, ISetPubkyData | undefined]>([
		['another app shares', { sourceApp: 'to.bitkit' }],
		['another app or phone manages', { dispatchNotice: 'other' }],
		['waits for a take-over', { dispatchNotice: 'takeover-failed' }],
		['was deleted', undefined],
	])('leaves a pubky alone that %s, whatever was kept', async (_, data) => {
		approve.mockResolvedValueOnce(err(new Error('dispatch-pending/retry: offline')));
		await approveNow();
		pubkyData = data;
		await runIfDue();
		expect(readKey).not.toHaveBeenCalled();
		expect(resume).not.toHaveBeenCalled();
		expect(takeOverSigning).not.toHaveBeenCalled();
	});

	it.each([
		['its regular work once it finds that this Ring manages the pubky', 'signing', undefined],
		['no more than to name what ended once it finds another signer', 'other', 'other'],
	] as const)('after the app was closed during a take-over does %s', async (_, state, notice) => {
		pubkyData = { dispatchNotice: 'retry' };
		restore.mockResolvedValueOnce(ok({ state, reconnect: [] }));
		await runIfDue();
		expect(takeOverSigning).not.toHaveBeenCalled();
		expect(pubkyData?.dispatchNotice).toBe(notice);
		expect(restore).toHaveBeenCalledTimes(1);
		expect(resume).toHaveBeenCalledTimes(1);
	});

	it('counts the hour for each pubky', async () => {
		await runIfDue();
		await resumeDispatchIfDue('pk:next', readKey);
		expect(resume).toHaveBeenCalledTimes(2);
	});

	it('comes again at once after one that failed or left something open', async () => {
		resume.mockResolvedValueOnce(ran('dispatch-pending/retry: offline'));
		await runIfDue();
		await runIfDue();
		expect(resume).toHaveBeenCalledTimes(2);
		await runIfDue();
		expect(resume).toHaveBeenCalledTimes(2);
	});

	it('goes on, each time after a short pause, for a pubky whose account the Dispatch lost', async () => {
		pubkyData = { dispatchNotice: 'lost' };
		resume.mockResolvedValue(ran('dispatch-refused/account-lost: x'));
		for (const run of [runIfDue, runForList, runIfDue]) {
			expect(await run()).toBe(true);
			now += 14_999;
			expect([await runIfDue(), await runForList()]).toEqual([false, false]);
			now += 1;
		}
		expect(resume).toHaveBeenCalledTimes(3);
		expect(takeOverSigning).not.toHaveBeenCalled();
		// Without an answer, the next one comes at once.
		resume.mockResolvedValue(ran('dispatch-pending/retry: offline'));
		expect([await runIfDue(), await runIfDue()]).toEqual([true, true]);
	});

	it('comes again when the key could not be read', async () => {
		readKey.mockResolvedValueOnce(err('locked'));
		await runIfDue();
		expect(resume).not.toHaveBeenCalled();
		await runIfDue();
		expect(resume).toHaveBeenCalledTimes(1);
	});

	it.each([
		['it', undefined, resume],
		['the restore before it', 'retry', restore],
	] as const)('is the only one while it is under way, also when %s fails', async (_, dispatchNotice, native) => {
		pubkyData = { dispatchNotice };
		const run = Promise.withResolvers<never>();
		native.mockReturnValueOnce(run.promise);
		const settle = (): Promise<unknown> => new Promise(resolve => setImmediate(resolve));
		const all: Promise<unknown>[] = [runIfDue()];
		await settle();
		// The list is shown again and again, and the user signs in somewhere.
		all.push(runForList(), runForList(), runForList(), resumeDispatch('pk:due', 'secret'));
		await settle();
		const approvalsTurn = dispatchTurn('pk:due');
		run.resolve(err(new Error('dispatch-pending/retry: offline')) as never);
		await approvalsTurn;
		await Promise.all(all);
		expect(native).toHaveBeenCalledTimes(1);
		// Asked for later, there is one more.
		await runForList();
		expect(native).toHaveBeenCalledTimes(2);
	});

	it('is one for all who asked at the same moment', async () => {
		const key = Promise.withResolvers<Result<string>>();
		readKey.mockReturnValue(key.promise);
		resume.mockResolvedValue(ran('dispatch-pending/retry: offline'));
		const all = [runIfDue(), runForList(), runForList()];
		await new Promise(resolve => setImmediate(resolve));
		key.resolve(ok('secret'));
		await Promise.all(all);
		expect(resume).toHaveBeenCalledTimes(1);
	});

	it.each([
		['before it started', true],
		['while it was under way', false],
	])('counts for who asked %s, also when it failed before their key was read', async (_, isBefore) => {
		const run = Promise.withResolvers<Awaited<ReturnType<typeof dispatchResume>>>();
		const key = Promise.withResolvers<Result<string>>();
		const settle = (): Promise<unknown> => new Promise(resolve => setImmediate(resolve));
		const askWithSlowKey = async (): Promise<unknown> => {
			readKey.mockReturnValueOnce(key.promise);
			all.push(runForList(), runIfDue());
			return settle();
		};
		resume.mockReturnValueOnce(run.promise);
		const all: Promise<boolean>[] = [];
		if (isBefore) await askWithSlowKey();
		else all.push(runIfDue());
		await settle();
		if (isBefore) all.push(runIfDue());
		else await askWithSlowKey();
		await settle();
		run.resolve(ran('dispatch-pending/retry: offline'));
		await settle();
		key.resolve(ok('secret'));
		expect(await Promise.all(all)).toEqual([true, true, true]);
		expect(resume).toHaveBeenCalledTimes(1);
	});

	it('counts for who asked before it ended and had to load a list first', async () => {
		const ended = endedDispatchRuns('pk:due');
		resume.mockResolvedValueOnce(ran('dispatch-pending/retry: offline'));
		await runIfDue();
		expect(await resumeDispatchIfDue('pk:due', readKey, true, ended)).toBe(true);
		expect(resume).toHaveBeenCalledTimes(1);
		// Nothing is unlocked for that.
		expect(readKey).toHaveBeenCalledTimes(1);
		await runForList();
		expect(resume).toHaveBeenCalledTimes(2);
	});

	it('does not start while an approval is open, which would have to wait for it', async () => {
		const key = Promise.withResolvers<Result<string>>();
		readKey.mockReturnValueOnce(key.promise);
		const early = runIfDue();
		await new Promise(resolve => setImmediate(resolve));
		const close = watchDispatchTurns('pk:due', jest.fn());
		key.resolve(ok('secret'));
		await Promise.all([early, runIfDue(), runForList()]);
		expect(resume).not.toHaveBeenCalled();
		// The one after the approval does.
		await resumeDispatch('pk:due', 'secret');
		expect(resume).toHaveBeenCalledTimes(1);
		close();
		now += HOUR;
		await runIfDue();
		expect(resume).toHaveBeenCalledTimes(2);
	});

	it('tries an approval again that was kept, also while its request is still open', async () => {
		await runIfDue();
		const close = watchDispatchTurns('pk:due', jest.fn());
		approve.mockResolvedValueOnce(err(new Error('dispatch-pending/retry: offline')));
		await approveNow();
		await runIfDue();
		close();
		expect(resume).toHaveBeenCalledTimes(2);
	});

	it('tries it, too, when the clock was set back since the last run', async () => {
		await runIfDue();
		now -= HOUR / 2;
		const close = watchDispatchTurns('pk:due', jest.fn());
		approve.mockResolvedValueOnce(err(new Error('dispatch-pending/retry: offline')));
		await approveNow();
		await runIfDue();
		close();
		expect(resume).toHaveBeenCalledTimes(2);
	});

	it('does not start for what a run went through with before Ring was closed while another approval is open', async () => {
		approve.mockResolvedValueOnce(err(new Error('dispatch-pending/retry: offline')));
		await approveNow();
		await runIfDue();
		now += HOUR / 2;
		// Another pubky with the same saved data: after a restart nothing but that is left.
		const close = watchDispatchTurns('pk:reopened', jest.fn());
		await resumeDispatchIfDue('pk:reopened', readKey);
		close();
		expect(resume).toHaveBeenCalledTimes(1);
		await resumeDispatchIfDue('pk:reopened', readKey);
		expect(resume).toHaveBeenCalledTimes(2);
	});

	it('does not start again for what a run went through with while another approval is open', async () => {
		approve.mockResolvedValueOnce(err(new Error('dispatch-pending/retry: offline')));
		await approveNow();
		// At the same moment as far as the clock tells.
		await runIfDue();
		now += HOUR / 2;
		const close = watchDispatchTurns('pk:due', jest.fn());
		await runIfDue();
		close();
		expect(resume).toHaveBeenCalledTimes(1);
		// It may have left something open.
		await runIfDue();
		expect(resume).toHaveBeenCalledTimes(2);
	});

	it.each([
		['under its name', 'Alice', 'Alice'],
		['under the usual placeholder without a name', '', 'pubky'],
	])('says once %s that a kept approval ended because another app has its name', async (_, name, title) => {
		pubkyData = { name };
		resume.mockResolvedValueOnce(ran(null, dropped('dispatch-refused/label-taken: shop.example')));
		await Promise.all([runIfDue(), runForList(), resumeDispatch('pk:due', 'secret')]);
		expect(jest.mocked(showToast).mock.calls).toEqual([
			[
				{
					type: 'error',
					title,
					description: 'auth.dispatchRefused.label-taken {"app":"shop.example"}',
					durationMs: 8000,
				},
			],
		]);
	});

	it('says one after the other what the runs of several pubkys found', async () => {
		const [first, second, third] = ['a.example', 'b.example', 'c.example'].map(app => ({
			answer: ran(null, dropped(`dispatch-refused/label-taken: ${app}`)),
			text: `auth.dispatchRefused.label-taken {"app":"${app}"}`,
		}));
		resume.mockResolvedValueOnce(first.answer).mockResolvedValueOnce(second.answer);
		const release = holdMessages();
		await runIfDue();
		release();
		expect(shownTexts()).toEqual([first.text]);
		// The one that waited is on the screen now.
		await resumeDispatchIfDue('pk:next', readKey);
		jest.advanceTimersByTime(8499);
		expect(shownTexts()).toEqual([first.text]);
		jest.advanceTimersByTime(1);
		expect(shownTexts()).toEqual([first.text, second.text]);
		jest.advanceTimersByTime(8500);
		// Nothing is on the screen any more.
		resume.mockResolvedValueOnce(third.answer);
		await resumeDispatch('pk:due', 'secret');
		expect(shownTexts()).toEqual([first.text, second.text, third.text]);
	});

	it('waits with what a run found until the result of what the user did had its time', async () => {
		resume.mockResolvedValueOnce(ran(null, dropped(null)));
		showResult({ type: 'error', title: 'common.error', description: 'refused', durationMs: 8000 });
		await runIfDue();
		jest.advanceTimersByTime(8499);
		expect(shownTexts()).toEqual(['refused']);
		jest.advanceTimersByTime(1);
		expect(shownTexts()).toEqual(['refused', 'auth.dispatchNotReady']);
	});

	it('goes on with the next message when the pubky of one was deleted while it waited', async () => {
		pubkyData = { name: 'Alice' };
		resume.mockResolvedValue(ran(null, dropped('dispatch-refused/label-taken: shop.example')));
		const release = holdMessages();
		await runIfDue();
		await resumeDispatchIfDue('pk:next', readKey);
		jest.mocked(getPubkyDataFromStore).mockImplementation(pubky => (pubky === 'pk:next' ? pubkyData : undefined) as never);
		release();
		expect(shownTexts()).toHaveLength(1);
	});

	it('says nothing about a pubky deleted meanwhile', async () => {
		resume.mockImplementationOnce(async () => {
			pubkyData = undefined;
			return ran(null, dropped('dispatch-refused/label-taken: shop.example'));
		});
		await runIfDue();
		expect(showToast).not.toHaveBeenCalled();
	});

	it.each([
		'dispatch-pending/retry: offline',
		'dispatch-refused/other-signer: x',
		// Nothing was kept.
		'dispatch-refused/update-required: x',
	])('says nothing about %s', async failure => {
		resume.mockResolvedValueOnce(ran(failure));
		await runIfDue();
		expect(showToast).not.toHaveBeenCalled();
	});

	describe('names an approval that ended', () => {
		const offline = 'dispatch-pending/retry: offline';
		const taken = 'dispatch-refused/label-taken: shop.example';
		const takenText = 'auth.dispatchRefused.label-taken {"app":"shop.example"}';
		const outdated = ran('dispatch-refused/update-required: x', dropped());

		it.each<[string | null, string | null, string, object, DispatchNotice | undefined]>([
			// Its hour was over.
			[null, null, 'auth.dispatchNotReady', {}, undefined],
			[null, offline, 'auth.dispatchNotReady', {}, undefined],
			// The signer stopped, and with it all of them.
			['x', 'dispatch-refused/other-signer: x', 'auth.dispatchRefused.other-signer', { durationMs: 8000 }, 'other'],
			['x', 'dispatch-refused/account-lost: x', 'auth.dispatchRefused.account-lost', { durationMs: 8000 }, 'lost'],
			['x', 'dispatch-refused/restore: x', 'auth.dispatchRefused.restore', { durationMs: 8000 }, 'restore'],
			// Only this one.
			['dispatch-refused/restore: x', null, 'auth.dispatchRefused.restore', { durationMs: 8000 }, 'restore'],
			[taken, null, takenText, { durationMs: 8000 }, undefined],
			[taken, offline, takenText, { durationMs: 8000 }, undefined],
			[taken, 'dispatch-refused/other-signer: x', takenText, { durationMs: 8000 }, 'other'],
			['dispatch-refused/no-dispatch: x', null, 'auth.dispatchRefused.any', {}, undefined],
			// No longer as the user confirmed it: the app's certificate was renewed, or the pubky is at another Dispatch.
			['dispatch-refused/request: x', null, 'auth.dispatchNotReady', {}, undefined],
			['dispatch-refused/origin: x', null, 'auth.dispatchNotReady', {}, undefined],
			// The signer only has more to do than one run does.
			['dispatch-refused/request: x', offline, 'auth.dispatchNotReady', {}, undefined],
		])('and says why: %s, while the signer answers %s', async (error, due, description, time, notice) => {
			pubkyData = { name: 'Alice' };
			resume.mockResolvedValueOnce(ran(due, dropped(error === 'x' ? null : error))).mockResolvedValue(ran(due));
			await resumeDispatch('pk:due', 'secret');
			await resumeDispatch('pk:due', 'secret');
			jest.runAllTimers();
			expect(jest.mocked(showToast).mock.calls).toEqual([[{ type: 'error', title: 'Alice', description, ...time }]]);
			expect(pubkyData?.dispatchNotice).toBe(notice);
		});

		it.each<ISetPubkyData>([
			{ dispatchNotice: 'retry' },
			{ dispatchNotice: 'clock' },
			{ dispatchNotice: 'failed' },
			{ dispatchNotice: 'other', dispatchNoticeUnchecked: true },
		])('also when the look before the run finds that another one manages the pubky (%j)', async noted => {
			pubkyData = { name: 'Alice', dispatchKeptAt: Date.now(), ...noted };
			restore.mockResolvedValue(ok({ state: 'other', reconnect: [] }));
			resume.mockResolvedValueOnce(ran('dispatch-refused/other-signer: x', dropped()));
			expect(await runIfDue()).toBe(true);
			jest.runAllTimers();
			expect(shownTexts()).toEqual(['auth.dispatchRefused.other-signer']);
			expect(pubkyData?.dispatchNotice).toBe('other');
			// No run comes after it.
			expect(await runIfDue()).toBe(false);
			expect(resume).toHaveBeenCalledTimes(1);
			expect(restore).toHaveBeenCalledTimes(1);
		});

		it.each<[string, () => unknown]>([
			['another approval finds', async () => {
				approve.mockResolvedValueOnce(err(new Error('dispatch-refused/other-signer: x')));
				await approveNow('b.example');
			}],
			['a revocation finds', async () => {
				revoke.mockResolvedValueOnce(err(new Error('dispatch-refused/other-signer: x')));
				await revokeNow();
			}],
			['the restore before an approval finds', () => openDispatchStore('pk:due', 'secret')],
			['"Set up again" finds', async () => {
				pubkyData = { ...pubkyData, dispatchNotice: 'lost' };
				await restoreDispatch('pk:due', 'secret', 'start');
			}],
			['the look before a run finds', () => {
				pubkyData = { ...pubkyData, dispatchNotice: 'retry' };
			}],
			// As before the user is asked whether Ring should manage it instead.
			['the record of the pubky says', () => noteStopped('pk:due', 'other')],
		])('also when %s that another one manages the pubky, until a run gets its answer', async (_, find) => {
			pubkyData = { name: 'Alice' };
			approve.mockResolvedValueOnce(err(new Error(offline)));
			await approveNow();
			restore.mockResolvedValue(ok({ state: 'other', reconnect: [] }));
			await find();
			resume
				.mockResolvedValueOnce(err(new Error(offline)))
				.mockResolvedValueOnce(ran(offline, approvalThat('pending', offline, 'shop.example')))
				.mockResolvedValueOnce(ran('dispatch-refused/other-signer: x', dropped(null, 'shop.example')));
			const runs: boolean[] = [];
			for (let run = 0; run < 4; run += 1) {
				// Also after the hour of the approval.
				now += HOUR;
				runs.push(await runIfDue());
				expect(pubkyData?.dispatchNotice).toBe('other');
			}
			jest.runAllTimers();
			expect(shownTexts()).toEqual(['auth.dispatchRefused.other-signer']);
			expect(runs).toEqual([true, true, true, false]);
			expect(takeOverSigning).not.toHaveBeenCalled();
		});

		it('also when the look before the run finds that the Dispatch lost the account', async () => {
			pubkyData = { name: 'Alice', dispatchNotice: 'retry' };
			restore.mockResolvedValue(err(new Error('dispatch-refused/account-lost: x')));
			resume.mockResolvedValueOnce(ran('dispatch-refused/account-lost: x', dropped()));
			expect(await runIfDue()).toBe(true);
			jest.runAllTimers();
			expect(shownTexts()).toEqual(['auth.dispatchRefused.account-lost']);
			expect(pubkyData?.dispatchNotice).toBe('lost');
		});

		it('and says nothing of one that has not', async () => {
			const open = [
				approvalThat('completed', null, 'a.example'),
				approvalThat('pending', offline, 'b.example'),
				approvalThat('unconfirmed', 'dispatch-pending/unconfirmed: x', 'c.example'),
			];
			resume.mockResolvedValueOnce(ran(null, ...open));
			await runIfDue();
			expect(showToast).not.toHaveBeenCalled();
		});

		it('one after the other, and a reason that several have only once', async () => {
			const other = 'dispatch-refused/update-required: x';
			resume.mockResolvedValueOnce(
				ran(null, dropped(taken, 'a.example'), dropped(other, 'b.example'), dropped(taken, 'c.example')),
			);
			await runIfDue();
			// All of its time, as the text is long. A toast takes the place of the one before.
			jest.advanceTimersByTime(8499);
			expect(shownTexts()).toEqual([takenText]);
			jest.advanceTimersByTime(1);
			expect(shownTexts()).toEqual([takenText, 'auth.dispatchRefused.update-required']);
			jest.runAllTimers();
			expect(showToast).toHaveBeenCalledTimes(2);
		});

		it.each<[string, DispatchNotice, DispatchNotice | undefined, string]>([
			['account-lost', 'lost', 'lost', 'auth.dispatchRefused.account-lost'],
			['account-lost', 'lost', undefined, 'auth.dispatchNotReady'],
			['account-lost', 'lost', 'other', 'auth.dispatchNotReady'],
			['other-signer', 'other', 'other', 'auth.dispatchRefused.other-signer'],
			['other-signer', 'other', 'takeover-failed', 'auth.dispatchRefused.other-signer'],
			['other-signer', 'other', undefined, 'auth.dispatchNotReady'],
			['restore', 'restore', 'restore', 'auth.dispatchRefused.restore'],
			['restore', 'restore', undefined, 'auth.dispatchNotReady'],
		])('and names a button only while it is there: %s, with %s first and then %s', async (code, first, then, text) => {
			const refused = `dispatch-refused/${code}: x`;
			resume.mockResolvedValueOnce(ran(refused, dropped(refused, 'a.example'), dropped('', 'b.example')));
			const release = holdMessages();
			await runIfDue();
			const noted = pubkyData?.dispatchNotice;
			pubkyData = { ...pubkyData, dispatchNotice: then };
			release();
			jest.runAllTimers();
			expect(noted).toBe(first);
			// The same text only once, whatever the reasons were.
			expect(shownTexts()).toEqual([...new Set([text, 'auth.dispatchNotReady'])]);
		});

		it('and only once when two reasons have the same text', async () => {
			const [one, another] = ['signature', 'no-dispatch'].map(code => `dispatch-refused/${code}: x`);
			resume.mockResolvedValueOnce(ran(null, dropped(one, 'a.example'), dropped(another, 'b.example')));
			await runIfDue();
			jest.runAllTimers();
			expect(shownTexts()).toEqual(['auth.dispatchRefused.any']);
		});

		it('also when Ring was closed before it could say so', async () => {
			let saved: ISetPubkyData | undefined;
			jest.mocked(flushStore).mockImplementationOnce(async () => {
				saved = pubkyData;
			});
			resume.mockResolvedValueOnce(ran(null, dropped(taken), dropped('dispatch-refused/link: https://relay.example/x', 'app')));
			const release = holdMessages();
			await runIfDue();
			expect(showToast).not.toHaveBeenCalled();
			// Only what the text needs: the rest may be private.
			expect(JSON.stringify(saved)).not.toContain('relay');
			pubkyData = undefined;
			release();
			expect(showToast).not.toHaveBeenCalled();

			pubkyData = saved;
			// Ring can be opened again while the first is on the screen.
			tellEnded('pk:due');
			tellEnded('pk:due');
			jest.runAllTimers();
			expect(shownTexts()).toEqual([takenText, 'auth.dispatchRefused.any']);
			tellEnded('pk:due');
			jest.runAllTimers();
			expect(showToast).toHaveBeenCalledTimes(2);
		});

		it.each<[string, string, AppStateStatus, boolean, Result<DispatchResumed>, string]>([
			// As an approval opens its app.
			['why an approval ended', 'another app', 'background', false, ran(null, dropped(taken)), takenText],
			['that Ring needs an update', 'another app', 'background', false, outdated, 'auth.dispatchOutdated'],
			// Android: Ring counts as active behind it, and the toast would come on the sheet.
			['why an approval ended', 'a sign-in sheet', 'active', true, ran(null, dropped(taken)), takenText],
			['that Ring needs an update', 'a sign-in sheet', 'active', true, outdated, 'auth.dispatchOutdated'],
		])('only once the user can see it: %s, with %s in front', async (...row) => {
			const [, , state, isSheet, answer, text] = row;
			resume.mockResolvedValueOnce(answer).mockResolvedValue(ran(answer.isOk() ? answer.value.due : null));
			const { currentState } = AppState;
			AppState.currentState = state;
			jest.mocked(isConsentSheetInFront).mockReturnValue(isSheet);
			await resumeDispatch('pk:due', 'secret');
			jest.runAllTimers();
			const before = shownTexts();
			AppState.currentState = 'active';
			jest.mocked(isConsentSheetInFront).mockReturnValue(false);
			await resumeDispatch('pk:due', 'secret');
			jest.runAllTimers();
			AppState.currentState = currentState;
			expect([before, shownTexts()]).toEqual([[], [text]]);
		});

		it.each<[string, AppStateStatus[]]>([
			['Ring is opened again', ['inactive', 'background', 'active']],
			['it is clear that Ring stays', ['active']],
			['the user told iOS not to open it', ['inactive', 'active']],
		])('not while Ring opens another app, but once %s', async (_, states) => {
			resume.mockResolvedValueOnce(ran(null, dropped(taken)));
			const { currentState } = AppState;
			const listeners = new Set<(state: AppStateStatus) => void>();
			jest.mocked(AppState.addEventListener).mockImplementationOnce((_type, listener) => {
				listeners.add(listener);
				return { remove: () => listeners.delete(listener) } as never;
			});
			holdWhileLeaving();
			await resumeDispatch('pk:due', 'secret');
			const shown = [shownTexts()];
			for (const state of states) {
				AppState.currentState = state;
				listeners.forEach(listener => listener(state));
				// As the app does when it was in the background.
				if (state === 'active' && states.includes('background')) tellEnded('pk:due');
				jest.advanceTimersByTime(5000);
				shown.push(shownTexts());
			}
			AppState.currentState = currentState;
			expect(shown).toEqual([...states.map(() => []), [takenText]]);
		});

		it.each<[string, AppStateStatus[]]>([
			['the user opens Ring again', ['background', 'active']],
			['the user answered what iOS asks', ['active']],
		])('not while iOS has Ring inactive, but once %s', async (_, states) => {
			resume.mockResolvedValueOnce(ran(null, dropped(taken)));
			const { currentState } = AppState;
			let listen: (state: AppStateStatus) => void = () => undefined;
			jest.mocked(AppState.addEventListener).mockImplementationOnce((_type, listener) => {
				listen = listener as typeof listen;
				return { remove: jest.fn() } as never;
			});
			AppState.currentState = 'inactive';
			// A message before it is over just then.
			const release = holdMessages();
			await resumeDispatch('pk:due', 'secret');
			release();
			jest.advanceTimersByTime(5000);
			const shown = [shownTexts()];
			for (const state of states) {
				AppState.currentState = state;
				listen(state);
				listen = () => undefined;
				if (state === 'active' && states.includes('background')) tellEnded('pk:due');
				shown.push(shownTexts());
			}
			AppState.currentState = currentState;
			expect(shown).toEqual([...states.map(() => []), [takenText]]);
		});

		it.each([
			['why an approval ended', ran(null, dropped(taken)), takenText],
			['that Ring needs an update', ran('dispatch-refused/update-required: x', dropped()), 'auth.dispatchOutdated'],
		])('again when something else took its place before it had its time: %s', async (_, answer, text) => {
			resume.mockResolvedValueOnce(answer).mockResolvedValue(ran(answer.isOk() ? answer.value.due : null));
			await resumeDispatch('pk:due', 'secret');
			jest.advanceTimersByTime(2000);
			showResult({ type: 'error', title: 'common.error', description: 'refused', durationMs: 8000 });
			jest.advanceTimersByTime(8499);
			const before = shownTexts();
			// By itself: no run comes first.
			jest.advanceTimersByTime(1);
			const after = shownTexts();
			jest.runAllTimers();
			await resumeDispatch('pk:due', 'secret');
			jest.runAllTimers();
			expect([before, after]).toEqual([[text, 'refused'], [text, 'refused', text]]);
			expect(shownTexts()).toEqual(after);
		});

		it.each<[AppStateStatus, number]>([
			['inactive', 1],
			// Nothing is shown there anyway, and what waits is said when Ring is opened again.
			['background', 0],
		])('and looks only once at when Ring is %s no more, however many wait', async (state, looks) => {
			resume.mockResolvedValueOnce(ran(null, dropped(taken, 'a.example'), dropped(null, 'b.example')));
			const { currentState } = AppState;
			AppState.currentState = state;
			jest.mocked(AppState.addEventListener).mockClear();
			if (state === 'background') holdWhileLeaving();
			await resumeDispatch('pk:due', 'secret');
			await resumeDispatch('pk:next', 'secret');
			tellEnded('pk:due');
			const listeners = jest.mocked(AppState.addEventListener).mock.calls.length;
			AppState.currentState = 'active';
			if (state === 'background') tellEnded('pk:due');
			const shown = shownTexts();
			jest.runAllTimers();
			AppState.currentState = currentState;
			expect(listeners).toBe(looks);
			expect(shown).toEqual(state === 'background' ? [takenText] : []);
			expect(shownTexts()).toEqual([takenText, 'auth.dispatchNotReady']);
		});

		it.each<[string, AppStateStatus[], Result<DispatchResumed>, string]>([
			['the user left it', ['inactive', 'background'], ran(null, dropped(taken)), takenText],
			['the user left it and came back', ['inactive', 'background', 'active'], ran(null, dropped(taken)), takenText],
			['the user left it and came back', ['background', 'active'], outdated, 'auth.dispatchOutdated'],
			['the user looks at the other apps', ['inactive'], ran(null, dropped(taken)), takenText],
			['iOS showed something over it', ['inactive', 'active'], ran(null, dropped(taken)), takenText],
		])('again when Ring was not in front for all of its time: %s (%j)', async (_, states, answer, text) => {
			resume.mockResolvedValueOnce(answer).mockResolvedValue(ran(answer.isOk() ? answer.value.due : null));
			const { enter, listeners, restoreAppState } = trackAppState();
			await resumeDispatch('pk:due', 'secret');
			jest.advanceTimersByTime(500);
			for (const state of states) {
				enter(state);
				// As the app does when it was in the background. On Android its time is over only after this.
				if (state === 'active' && states.includes('background')) tellEnded('pk:due');
			}
			// Its time is over, and Ring is opened again at the latest now.
			jest.advanceTimersByTime(8000);
			enter('active');
			tellEnded('pk:due');
			jest.runAllTimers();
			await resumeDispatch('pk:due', 'secret');
			jest.runAllTimers();
			restoreAppState();
			expect(shownTexts()).toEqual([text, text]);
			expect(listeners.size).toBe(0);
		});

		it.each<[string, number, AppStateStatus, string[], string[]]>([
			['and once when it is', 500, 'active', [], [takenText]],
			['and then at once when that took long', 61000, 'active', [takenText], [takenText]],
			['and not when it is not', 500, 'background', [], []],
		])('only once Ring knows whether it is in front, as just after its start, %s', async (...row) => {
			const [, ms, state, soon, texts] = row;
			resume.mockResolvedValueOnce(ran(null, dropped(taken)));
			const { enter, listeners, restoreAppState } = trackAppState();
			enter('unknown');
			await resumeDispatch('pk:due', 'secret');
			jest.advanceTimersByTime(ms);
			const early = shownTexts();
			enter(state);
			const then = shownTexts();
			jest.runAllTimers();
			restoreAppState();
			expect([early, then, shownTexts()]).toEqual([[], soon, texts]);
			expect(listeners.size).toBe(0);
		});

		it('which counts as unseen when it came before Ring knew that, as the result of a tap can', () => {
			AppState.currentState = 'unknown';
			const seen = jest.fn();
			showResult({ type: 'error', title: 'x', description: 'result' }, seen);
			AppState.currentState = 'active';
			jest.runAllTimers();
			expect(shownTexts()).toEqual(['result']);
			expect(seen).not.toHaveBeenCalled();
		});

		it.each([
			['at once when its hour was over', [dropped()], ['auth.dispatchNotReady']],
			// That text can name a button that goes with the answer.
			['only then for another reason', [dropped(), dropped(taken, 'b.example')], []],
		])('while Ring still asks who manages the pubky, %s', async (_, ended, texts) => {
			pubkyData = { dispatchNotice: 'lost' };
			installId.mockResolvedValue(ok('0a'));
			const answer = Promise.withResolvers<Awaited<ReturnType<typeof dispatchRestore>>>();
			restore.mockReturnValueOnce(answer.promise);
			resume.mockResolvedValueOnce(ran(null, ...ended));
			const run = runIfDue();
			await new Promise(resolve => setImmediate(resolve));
			await new Promise(resolve => setImmediate(resolve));
			const shown = shownTexts();
			answer.resolve(ok({ state: 'signing', reconnect: [] }));
			await run;
			jest.runAllTimers();
			expect(restore).toHaveBeenCalledTimes(1);
			expect(shown).toEqual(texts);
			expect(shownTexts()).toHaveLength(ended.length);
		});

		it('also of one that ends for the same reason while that is on the screen', async () => {
			resume
				.mockResolvedValueOnce(ran(null, dropped(taken, 'a.example')))
				.mockResolvedValueOnce(ran(null, dropped(taken, 'b.example')));
			await resumeDispatch('pk:due', 'secret');
			jest.advanceTimersByTime(8000);
			await resumeDispatch('pk:due', 'secret');
			jest.runAllTimers();
			expect(shownTexts()).toEqual([takenText, takenText]);
		});

		it('goes on when that could not be saved', async () => {
			jest.mocked(flushStore).mockRejectedValueOnce(new Error('disk full'));
			resume.mockResolvedValueOnce(ran(null, dropped(taken)));
			await runIfDue();
			expect(shownTexts()).toEqual([takenText]);
		});

		it.each([
			['approved', ok('')],
			['tried', err<string>(new Error(offline))],
		])('unless the user %s it again meanwhile', async (_, answer) => {
			resume.mockResolvedValueOnce(ran(null, dropped(taken, 'shop.example'), dropped(null, 'other.example')));
			const release = holdMessages();
			await runIfDue();
			approve.mockResolvedValueOnce(answer);
			await approveNow('shop.example');
			release();
			jest.runAllTimers();
			expect(shownTexts()).toEqual(['auth.dispatchNotReady']);
		});

		it('also when two apps with the same client ID end for different reasons', async () => {
			resume.mockResolvedValueOnce(ran(null, dropped(taken, 'app', 'first'), dropped(null, 'app', 'second')));
			await runIfDue();
			jest.runAllTimers();
			expect(shownTexts()).toEqual([takenText, 'auth.dispatchNotReady']);
		});

		it.each([
			['another app', 'other.example'],
			['another app with the same client ID', 'shop.example'],
		])('although %s was approved before the user was told', async (_, clientId) => {
			resume.mockResolvedValueOnce(ran(null, dropped(taken, 'shop.example', 'first')));
			const release = holdMessages();
			await runIfDue();
			approve.mockResolvedValueOnce(ok(''));
			await approveNow(clientId, 'second');
			release();
			jest.runAllTimers();
			expect(shownTexts()).toEqual([takenText]);
		});

		it.each([
			['went through', ok('')],
			['was refused', err<string>(new Error('dispatch-refused/request: x'))],
		])('that is still kept when another one %s', async (_, answer) => {
			approve.mockResolvedValueOnce(err(new Error(offline))).mockResolvedValueOnce(answer);
			await approveNow('shop.example', 'first');
			await approveNow('shop.example', 'second');
			resume.mockResolvedValueOnce(ran(null, dropped(taken, 'shop.example', 'first')));
			await runIfDue();
			jest.runAllTimers();
			expect(shownTexts()).toEqual([takenText]);
		});

		it('and goes on with one that has to wait, also while another approval is open', async () => {
			approve.mockResolvedValueOnce(err(new Error(offline)));
			await approveNow();
			const close = watchDispatchTurns('pk:due', jest.fn());
			resume.mockResolvedValue(ran(null, approvalThat('pending', offline, 'shop.example')));
			expect([await runIfDue(), await runIfDue()]).toEqual([true, true]);
			resume.mockResolvedValue(ran());
			expect([await runIfDue(), await runIfDue()]).toEqual([true, false]);
			close();
		});

		it('and comes back within the hour while one has to wait', async () => {
			resume.mockResolvedValueOnce(ran(null, approvalThat('pending', offline, 'shop.example')));
			const resumed = await resumeDispatch('pk:due', 'secret');
			expect(resumed.isOk() && resumed.value).toBe(false);
			expect([await runIfDue(), await runIfDue()]).toEqual([true, false]);
		});
	});

	describe('refused because a newer version wrote the records', () => {
		const UPDATE = 'dispatch-refused/update-required: x';
		const offline = err<never>(new Error('dispatch-pending/retry: offline'));
		const outdated = err<never>(new Error(UPDATE));
		const told = [{ type: 'error', title: 'Alice', description: 'auth.dispatchOutdated' }];
		const ended = { type: 'error', title: 'Alice', description: 'auth.dispatchRefused.update-required' };
		// As the sheet does, which shows it.
		const approveShown = async (): Promise<void> => {
			const res = await approveNow();
			if (res.isErr()) noteOutdatedShown('pk:due', res.error);
		};
		const revokeShown = async (): Promise<void> => {
			const res = await revokeDispatchApp('to.bitkit', 'pk:due', 'secret');
			if (res.isErr() && isRingOutdated(res.error)) noteOutdatedTold('pk:due');
		};
		beforeEach(() => {
			pubkyData = { name: 'Alice' };
		});

		it.each([
			['an approval', approve, approveNow, 0, ran(UPDATE, dropped())],
			// Found after its hour, as Ring wasn't open.
			['an approval', approve, approveNow, 2 * HOUR, ran(UPDATE, dropped())],
			['a revocation', revoke, revokeNow, 2 * HOUR, ran(UPDATE)],
			// The records on this phone are newer: nothing is tried.
			['an approval', approve, approveNow, 0, outdated],
			['a revocation', revoke, revokeNow, 2 * HOUR, outdated],
		])('says once for %s that was kept that Ring needs an update', async (_, native, ask, later, first) => {
			resume.mockResolvedValue(first.isOk() ? ran(UPDATE) : first);
			for (const toasts of [[told], [told, told]]) {
				native.mockResolvedValueOnce(offline);
				await ask();
				now += later;
				resume.mockResolvedValueOnce(first);
				await runIfDue();
				await runIfDue();
				jest.runAllTimers();
				expect(jest.mocked(showToast).mock.calls).toEqual(toasts);
				expect(pubkyData?.dispatchKeptUntried).toBeUndefined();
			}
		});

		it.each([
			['an approval', approve, approveShown],
			['a revocation', revoke, revokeShown],
		])('says nothing more about %s that was kept once its sheet said so', async (_, native, ask) => {
			native.mockResolvedValueOnce(offline).mockResolvedValueOnce(outdated);
			await ask();
			await ask();
			resume.mockResolvedValue(ran(UPDATE));
			await runIfDue();
			await runIfDue();
			expect(showToast).not.toHaveBeenCalled();
		});

		it('says nothing more, too, once the restore before an approval had its sheet say so', async () => {
			approve.mockResolvedValueOnce(offline);
			await approveNow();
			restore.mockResolvedValue(outdated);
			const opened = await openDispatchStore('pk:due', 'secret');
			if (opened.isErr()) noteOutdatedShown('pk:due', opened.error);
			await runIfDue();
			expect(restore).toHaveBeenCalledTimes(2);
			expect(showToast).not.toHaveBeenCalled();
		});

		it('still says it for a revocation that was kept when the sheet was about an approval', async () => {
			revoke.mockResolvedValueOnce(offline);
			await revokeNow();
			approve.mockResolvedValueOnce(outdated);
			await approveShown();
			resume.mockResolvedValue(ran(UPDATE));
			await runIfDue();
			await runIfDue();
			expect(jest.mocked(showToast).mock.calls).toEqual([told]);
		});

		it('still says it when the sheet was closed before it could say so', async () => {
			approve.mockResolvedValueOnce(offline).mockResolvedValueOnce(outdated);
			await approveNow();
			await approveNow();
			restore.mockResolvedValueOnce(outdated);
			expect((await openDispatchStore('pk:due', 'secret')).isErr()).toBe(true);
			resume.mockResolvedValue(ran(UPDATE));
			await runIfDue();
			await runIfDue();
			expect(jest.mocked(showToast).mock.calls).toEqual([told]);
		});

		it.each([
			['the first try', [outdated]],
			['a later one', [offline, outdated]],
		])('still says it for a revocation when its sheet could not after %s', async (_, answers) => {
			for (const answer of answers) {
				revoke.mockResolvedValueOnce(answer);
				await revokeNow();
			}
			resume.mockResolvedValue(ran(UPDATE));
			await runIfDue();
			await runIfDue();
			jest.runAllTimers();
			expect(jest.mocked(showToast).mock.calls).toEqual([told]);
		});

		it('says it for a revocation also when it did for one before', async () => {
			for (const toasts of [[told], [told, told]]) {
				revoke.mockResolvedValueOnce(outdated);
				await revokeNow();
				resume.mockResolvedValue(ran(UPDATE));
				await runIfDue();
				jest.runAllTimers();
				expect(jest.mocked(showToast).mock.calls).toEqual(toasts);
			}
		});

		it('does not start again under an open approval once a revocation said so', async () => {
			revoke.mockResolvedValueOnce(offline).mockResolvedValueOnce(outdated);
			await revokeNow();
			await revokeShown();
			resume.mockResolvedValue(ran(UPDATE));
			const close = watchDispatchTurns('pk:due', jest.fn());
			await runIfDue();
			close();
			expect(resume).not.toHaveBeenCalled();
			await runIfDue();
			expect(resume).toHaveBeenCalledTimes(1);
		});

		it('does not start again under an open approval once a run found it and the user knows', async () => {
			approve.mockResolvedValueOnce(offline).mockResolvedValueOnce(outdated);
			await approveNow();
			await approveShown();
			resume.mockResolvedValue(ran(UPDATE));
			const close = watchDispatchTurns('pk:due', jest.fn());
			await runIfDue();
			const calls = resume.mock.calls.length;
			await runIfDue();
			await runIfDue();
			close();
			expect(resume).toHaveBeenCalledTimes(calls);
		});

		it('goes on trying an approval that was kept when the sheet of another one said so', async () => {
			await runIfDue();
			approve.mockResolvedValueOnce(offline).mockResolvedValueOnce(outdated);
			await approveNow();
			await approveShown();
			expect(await runIfDue()).toBe(true);
			// Its app, too, was connected by a newer version.
			resume.mockResolvedValueOnce(ran(null, dropped(UPDATE)));
			expect(await runIfDue()).toBe(true);
			expect(resume).toHaveBeenCalledTimes(3);
			expect(jest.mocked(showToast).mock.calls).toEqual([[ended]]);
		});

		it.each([
			['its hour is over', ran(null, dropped(null, 'shop.example')), 'auth.dispatchNotReady'],
			['Ring needs an update for it, too', ran(UPDATE, dropped(null, 'shop.example')), 'auth.dispatchOutdated'],
		])('for a revocation says nothing of an approval kept before that is shown, until %s', async (_, end, text) => {
			revoke.mockResolvedValueOnce(offline);
			await revokeNow();
			resume
				.mockResolvedValueOnce(ran(UPDATE))
				.mockResolvedValueOnce(ran('dispatch-pending/retry: offline'))
				.mockResolvedValueOnce(end)
				.mockResolvedValue(ran());
			const release = holdMessages();
			await runIfDue();
			await runIfDue();
			approve.mockResolvedValueOnce(offline);
			await approveNow();
			release();
			jest.runAllTimers();
			// About the revocation, and nothing says that the approval was refused.
			expect(shownTexts()).toEqual(['auth.dispatchOutdated']);
			for (let run = 0; run < 2; run += 1) await runIfDue();
			jest.runAllTimers();
			expect(shownTexts()).toEqual(['auth.dispatchOutdated', text]);
		});

		it('counts as said only once it is shown, and says it once', async () => {
			approve.mockResolvedValueOnce(offline);
			await approveNow();
			resume.mockResolvedValueOnce(ran(UPDATE, dropped())).mockResolvedValue(ran(UPDATE));
			const release = holdMessages();
			await runIfDue();
			await runIfDue();
			// Closed now, Ring says it after the next start.
			expect(pubkyData?.dispatchOutdatedTold).toBe(false);
			expect(Object.values(pubkyData?.dispatchEnded ?? {})).toEqual(['dispatch-refused/update-required: ']);
			release();
			jest.runAllTimers();
			expect(pubkyData?.dispatchOutdatedTold).toBe(true);
			expect(pubkyData?.dispatchEnded).toEqual({});
			expect(jest.mocked(showToast).mock.calls).toEqual([told]);
		});

		it.each([
			['when the next run finds it, too', outdated, [told]],
			['not once a run went through', ran(), []],
		])('says it after its hour when a sign-in sheet was in front before, but %s', async (_, next, toasts) => {
			approve.mockResolvedValueOnce(offline);
			await approveNow();
			jest.mocked(isConsentSheetInFront).mockReturnValue(true);
			// It names no approval that ended.
			resume.mockResolvedValue(outdated);
			await runIfDue();
			jest.mocked(isConsentSheetInFront).mockReturnValue(false);
			resume.mockResolvedValueOnce(next);
			for (let run = 0; run < 2; run += 1) {
				now += 2 * HOUR;
				await runIfDue();
				jest.runAllTimers();
			}
			expect(resume).toHaveBeenCalledTimes(3);
			expect(jest.mocked(showToast).mock.calls).toEqual(toasts);
		});

		it('says so, too, when already the restore before it is', async () => {
			approve.mockResolvedValueOnce(offline);
			await approveNow();
			pubkyData = { ...pubkyData, dispatchNotice: 'retry' };
			restore.mockResolvedValue(outdated);
			await runIfDue();
			await runIfDue();
			expect(restore).toHaveBeenCalledTimes(2);
			expect(jest.mocked(showToast).mock.calls).toEqual([told]);
		});

		it.each([
			['nothing else is open', []],
			['another approval has to wait', [approvalThat('pending', 'dispatch-pending/retry: offline', 'app')]],
		])('says once that it was only one approval, while Ring still manages the pubky and %s', async (_, others) => {
			approve.mockResolvedValueOnce(offline);
			await approveNow();
			resume.mockResolvedValueOnce(ran(null, dropped(UPDATE), ...others)).mockResolvedValue(ran(null, ...others));
			await runIfDue();
			await runIfDue();
			jest.runAllTimers();
			expect(resume).toHaveBeenCalledTimes(2);
			expect(jest.mocked(showToast).mock.calls).toEqual([[ended]]);
		});

		it('says nothing more after that when Ring cannot manage the pubky either, until something is kept', async () => {
			approve.mockResolvedValueOnce(offline);
			await approveNow();
			resume.mockResolvedValueOnce(ran(null, dropped(UPDATE))).mockResolvedValue(ran(UPDATE));
			for (let run = 0; run < 3; run += 1) await runIfDue();
			jest.runAllTimers();
			expect(jest.mocked(showToast).mock.calls).toEqual([[ended]]);
			revoke.mockResolvedValueOnce(offline);
			await revokeNow();
			await runIfDue();
			jest.runAllTimers();
			expect(jest.mocked(showToast).mock.calls).toEqual([[ended], told]);
		});

		it('says both when a revocation is kept, which only an update sends', async () => {
			revoke.mockResolvedValueOnce(offline);
			await revokeNow();
			resume
				.mockResolvedValueOnce(ran('dispatch-pending/retry: offline', dropped(UPDATE)))
				.mockResolvedValue(ran(UPDATE));
			for (let run = 0; run < 3; run += 1) await runIfDue();
			jest.runAllTimers();
			expect(jest.mocked(showToast).mock.calls).toEqual([[ended], told]);
		});

		it('says it once for all approvals that end together, also when one ended before while that waited', async () => {
			approve.mockResolvedValueOnce(offline);
			await approveNow();
			resume
				.mockResolvedValueOnce(ran(null, dropped(UPDATE, 'a.example')))
				.mockResolvedValueOnce(ran(UPDATE, dropped(null, 'b.example'), dropped(null, 'c.example')));
			const release = holdMessages();
			await runIfDue();
			await runIfDue();
			release();
			jest.runAllTimers();
			expect(jest.mocked(showToast).mock.calls).toEqual([[ended]]);
		});

		it('counts the run, when its other work went through', async () => {
			pubkyData = { dispatchNotice: 'other' };
			approve.mockResolvedValueOnce(offline);
			await approveNow();
			// One of an app that native cannot tell from another without a name.
			pubkyData = { ...pubkyData, dispatchRevoking: ['shop.example'] };
			jest.mocked(dispatchEnrolledApps).mockResolvedValue(ok(['dispatch-app:yyyyyyyyyyyyyyyyyyyyyyyyyy']));
			installId.mockResolvedValue(ok('0a'));
			restore.mockResolvedValue(ok({ state: 'signing', reconnect: [] }));
			resume.mockResolvedValueOnce(ran(null, dropped(UPDATE)));
			const resumed = await resumeDispatch('pk:due', 'secret');
			expect(resumed.isOk() && resumed.value).toBe(true);
			expect(pubkyData?.dispatchKeptUntried).toBeUndefined();
			expect(pubkyData?.dispatchRevoking).toEqual([]);
			expect(pubkyData?.dispatchNotice).toBeUndefined();
			await runForList();
			expect(resume).toHaveBeenCalledTimes(1);
		});
	});

	it('waits for the run an approval started, which counts', async () => {
		const run = Promise.withResolvers<Awaited<ReturnType<typeof dispatchResume>>>();
		resume.mockReturnValueOnce(run.promise);
		const approved = resumeDispatch('pk:due', 'secret');
		const periodic = runIfDue();
		await new Promise(resolve => setImmediate(resolve));
		expect(resume).toHaveBeenCalledTimes(1);
		run.resolve(ran());
		await Promise.all([approved, periodic]);
		expect(resume).toHaveBeenCalledTimes(1);
	});

	it('starts afresh after a wipe', async () => {
		await runIfDue();
		await wipeDispatchStore(async () => ok(true));
		await runIfDue();
		expect(resume).toHaveBeenCalledTimes(2);
	});

	describe('while another call that opens the signer', () => {
		let run: PromiseWithResolvers<Awaited<ReturnType<typeof dispatchResume>>>;
		let periodic: Promise<boolean>;
		const settle = (): Promise<unknown> => new Promise(resolve => setImmediate(resolve));
		beforeEach(async () => {
			run = Promise.withResolvers();
			resume.mockReturnValueOnce(run.promise);
			periodic = runIfDue();
			await settle();
			expect(resume).toHaveBeenCalledTimes(1);
		});
		afterEach(async () => {
			run.resolve(ran());
			await periodic;
		});

		it('is an approval, has a wait of its own, for this pubky and for a restore', async () => {
			const steps: string[] = [];
			const restored = Promise.withResolvers<Awaited<ReturnType<typeof dispatchRestore>>>();
			restore.mockReturnValueOnce(restored.promise);
			const restoring = restoreDispatch('pk:due', 'secret');
			const turn = dispatchTurn('pk:due').then(() => steps.push('turn'));
			await dispatchTurn('pk:next');
			run.resolve(ran());
			await periodic;
			await settle();
			expect(steps).toEqual([]);
			restored.resolve(ok({ state: 'none', reconnect: [] }));
			await Promise.all([restoring, turn]);
			expect(steps).toEqual(['turn']);
		});

		it('is a take-over, leaves it to the next start should Ring be closed', async () => {
			const taken = restoreDispatch('pk:due', 'secret', 'takeOver');
			await settle();
			let noted: unknown;
			takeOverSigning.mockImplementation(async () => {
				noted = pubkyData?.dispatchNotice;
				return ok({ state: 'signing', reconnect: [] });
			});
			run.resolve(ran('dispatch-refused/other-signer: another'));
			await periodic;
			expect((await taken).isOk()).toBe(true);
			expect(noted).toBe('takeover-failed');
			expect(pubkyData?.dispatchNotice).toBeUndefined();
		});

		it('is for a pubky deleted meanwhile, signs nothing', async () => {
			const waiting = [
				approveNow(),
				restoreDispatch('pk:due', 'secret', 'takeOver'),
				resumeDispatch('pk:due', 'secret'),
			];
			await settle();
			pubkyData = undefined;
			run.resolve(ran());
			await Promise.all([periodic, ...waiting]);
			expect(approve).not.toHaveBeenCalled();
			expect(takeOverSigning).not.toHaveBeenCalled();
			expect(resume).toHaveBeenCalledTimes(1);
		});
	});

	it.each<[string, ISetPubkyData | undefined]>([
		['another app shares', { sourceApp: 'to.bitkit' }],
		['another app or phone manages', { dispatchNotice: 'other' }],
		['waits for a take-over', { dispatchNotice: 'takeover-failed' }],
		['was deleted', undefined],
	])('reads and sends nothing for a pubky that %s', async (_, data) => {
		pubkyData = data;
		await runIfDue();
		expect(readEntry).not.toHaveBeenCalled();
		expect(readKey).not.toHaveBeenCalled();
		expect(resume).not.toHaveBeenCalled();
		expect(takeOverSigning).not.toHaveBeenCalled();
		expect(pubkyData).toEqual(data);
	});

	it('reads no key on a device that never approved an enrollment', async () => {
		readEntry.mockResolvedValue({ status: 'not_found' });
		await runIfDue();
		expect(readKey).not.toHaveBeenCalled();
		expect(random).not.toHaveBeenCalled();
	});

	it('leaves a take-over alone that the user started meanwhile', async () => {
		readKey.mockImplementationOnce(async () => {
			pubkyData = { dispatchNotice: 'takeover-failed' };
			return ok('secret');
		});
		await runIfDue();
		expect(takeOverSigning).not.toHaveBeenCalled();
		expect(resume).not.toHaveBeenCalled();
		expect(pubkyData).toEqual({ dispatchNotice: 'takeover-failed' });
	});

	it('goes on with a restore, which is never a take-over', async () => {
		pubkyData = { dispatchNotice: 'retry' };
		restore.mockResolvedValueOnce(err(new Error('dispatch-pending/retry: offline')));
		await runIfDue();
		expect(resume).not.toHaveBeenCalled();
		await runIfDue();
		expect(restore).toHaveBeenCalledTimes(2);
		expect(resume).toHaveBeenCalledTimes(1);
		expect(takeOverSigning).not.toHaveBeenCalled();
		expect(pubkyData?.dispatchNotice).toBeUndefined();
	});

	it('leaves a restore that would disconnect apps to the user', async () => {
		approve.mockResolvedValueOnce(err(new Error('dispatch-pending/retry: offline')));
		await approveNow();
		pubkyData = { ...pubkyData, dispatchNotice: 'retry' };
		restore.mockResolvedValue(ok({ state: 'confirm', reconnect: [], lost: ['app'], survey: 's' }));
		await runIfDue();
		await runIfDue();
		expect(restore).toHaveBeenCalledTimes(1);
		expect(resume).not.toHaveBeenCalled();
		// The pubky's page has the button for it.
		expect(pubkyData?.dispatchNotice).toBe('other');
	});
});

it('has an approval wait for a run under way for the same pubky only', async () => {
	readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
	const run = Promise.withResolvers<Awaited<ReturnType<typeof dispatchResume>>>();
	resume.mockReturnValueOnce(run.promise);
	approve.mockResolvedValue(ok(undefined));
	const approveFor = (pubky: string): Promise<unknown> =>
		approveDispatchEnrollment('pubkyauth://x', pubky, pubky, { dir: '/d', key: 'k' }, {} as DispatchEnrollmentReview);
	const resumed = resumeDispatch('pk', 'secret');
	await new Promise(resolve => setImmediate(resolve));
	const waiting = approveFor('pk');
	await approveFor('pk:next');
	expect(approve.mock.calls.map(([, secretKey]) => secretKey)).toEqual(['pk:next']);
	run.resolve(ran());
	await Promise.all([resumed, waiting]);
	expect(approve.mock.calls.map(([, secretKey]) => secretKey)).toEqual(['pk:next', 'pk']);
});

it('tells who watches a pubky once the last call that signs for it is done', async () => {
	readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
	const run = Promise.withResolvers<Awaited<ReturnType<typeof dispatchResume>>>();
	resume.mockReturnValueOnce(run.promise).mockResolvedValue(ran('dispatch-pending/retry: offline'));
	const onFree = jest.fn();
	const onOtherFree = jest.fn();
	const stop = watchDispatchTurns('pk', onFree);
	const stopOther = watchDispatchTurns('pk:other', onOtherFree);
	const both = [resumeDispatch('pk', 'secret'), resumeDispatch('pk', 'secret')];
	await new Promise(setImmediate);
	expect(onFree).not.toHaveBeenCalled();
	expect([isSignerBusy('pk'), isSignerBusy('pk:other')]).toEqual([true, false]);
	run.resolve(ran());
	await Promise.all(both);
	await new Promise(setImmediate);
	expect(onFree).toHaveBeenCalledTimes(1);
	expect(isSignerBusy('pk')).toBe(false);

	stop();
	await resumeDispatch('pk', 'secret');
	await new Promise(setImmediate);
	expect(onFree).toHaveBeenCalledTimes(1);
	expect(onOtherFree).not.toHaveBeenCalled();
	stopOther();
});

describe('a revocation while no run is under way', () => {
	const busy = err<boolean>(new Error('dispatch-pending/retry: signer: the store is in use'));
	const settle = (): Promise<unknown> => new Promise(resolve => setImmediate(resolve));
	beforeEach(() => {
		readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
		enrolled.mockResolvedValue(ok(false));
		jest.mocked(dispatchEnrolledApps).mockResolvedValue(ok([]));
		resume.mockResolvedValue(ran());
	});

	it('holds up what else signs for the pubky, and sends one that overlaps it right after', async () => {
		const first = Promise.withResolvers<Awaited<ReturnType<typeof dispatchRevokeApp>>>();
		revoke.mockReturnValueOnce(first.promise).mockResolvedValueOnce(busy);
		const shop = revokeDispatchApp('shop.example', 'pk', 'secret');
		await settle();
		const other = revokeDispatchApp('other.example', 'pk', 'secret');
		let isFree = false;
		const turn = dispatchTurn('pk').then(() => {
			isFree = true;
		});
		await settle();
		// Both are recorded at once. The second needs the signer, which the first one has.
		expect(revoke.mock.calls.map(([clientId]) => clientId)).toEqual(['shop.example', 'other.example']);
		expect(resume).not.toHaveBeenCalled();
		expect(isFree).toBe(false);
		first.resolve(ok(true));
		expect((await shop).isOk()).toBe(true);
		expect((await other).isOk()).toBe(true);
		expect(resume).toHaveBeenCalledTimes(1);
		expect(revoke).toHaveBeenCalledTimes(2);
		await turn;
	});

	it('is sent again also when one that began after it had the signer first', async () => {
		const first = Promise.withResolvers<Awaited<ReturnType<typeof dispatchRevokeApp>>>();
		revoke.mockReturnValueOnce(first.promise).mockResolvedValueOnce(ok(true));
		const shop = revokeDispatchApp('shop.example', 'pk', 'secret');
		await settle();
		const other = revokeDispatchApp('other.example', 'pk', 'secret');
		await settle();
		first.resolve(busy);
		expect((await shop).isOk()).toBe(true);
		expect((await other).isOk()).toBe(true);
		expect(resume).toHaveBeenCalledTimes(1);
	});

	it('is saved before it starts, so its app can be tried again after Ring was closed', async () => {
		const saving = Promise.withResolvers<void>();
		jest.mocked(flushStore).mockReturnValueOnce(saving.promise);
		revoke.mockResolvedValueOnce(ok(true));
		const revoked = revokeDispatchApp('shop.example', 'pk', 'secret');
		await settle();
		expect(pubkyData?.dispatchRevoking).toEqual(['shop.example']);
		expect(revoke).not.toHaveBeenCalled();
		saving.resolve();
		expect((await revoked).isOk()).toBe(true);
		expect(pubkyData?.dispatchRevoking).toEqual([]);
	});

	it('keeps its app to try again when a run goes through that began before native recorded it', async () => {
		const saving = Promise.withResolvers<void>();
		jest.mocked(flushStore).mockReturnValueOnce(saving.promise);
		const answer = Promise.withResolvers<Awaited<ReturnType<typeof dispatchRevokeApp>>>();
		revoke.mockReturnValueOnce(answer.promise);
		jest.mocked(dispatchEnrolledApps).mockResolvedValue(ok(['dispatch-app:yyyyyyyyyyyyyyyyyyyyyyyyyy']));
		const revoked = revokeDispatchApp('shop.example', 'pk', 'secret');
		await settle();
		await resumeDispatch('pk', 'secret');
		expect(pubkyData?.dispatchRevoking).toEqual(['shop.example']);
		saving.resolve();
		await settle();
		answer.resolve(busy);
		await revoked;
	});

	it('leaves the signer ID to a restore beside it, which can make another one', async () => {
		let saved: string | undefined;
		readEntry.mockImplementation(async ({ key }: { key: string }) => {
			const value = key.startsWith('dispatch-install-id') ? saved : 'a'.repeat(64);
			return value ? { status: 'found', value } : { status: 'not_found' };
		});
		setValue.mockImplementation(async ({ value }: { value: string }) => {
			saved = value;
			return ok(value);
		});
		const restoring = Promise.withResolvers<Awaited<ReturnType<typeof dispatchRestore>>>();
		restore.mockReturnValueOnce(restoring.promise);
		const restored = restoreDispatch('pk', 'secret');
		await settle();
		installId.mockResolvedValue(ok('0a'));
		revoke.mockResolvedValueOnce(ok(true));
		const revoked = revokeDispatchApp('shop.example', 'pk', 'secret');
		await settle();
		installId.mockResolvedValue(ok('0b'));
		restoring.resolve(err(new Error('dispatch-pending/retry: offline')));
		await Promise.all([restored, revoked, dispatchTurn('pk')]);
		expect(saved).toBe('0b');
	});

	it.each([
		['the Dispatch answers so', 'dispatch-refused/other-signer: x'],
		['the run that sends it finds out', 'dispatch-pending/retry: busy'],
	])('leaves nothing to try again when another signer manages the pubky: %s', async (_, answer) => {
		const run = Promise.withResolvers<Awaited<ReturnType<typeof dispatchResume>>>();
		resume.mockReturnValueOnce(run.promise);
		resume.mockResolvedValue(ran('dispatch-refused/other-signer: x'));
		const resumed = resumeDispatch('pk', 'secret');
		await settle();
		revoke.mockResolvedValueOnce(err(new Error(answer)));
		// Native keeps it, and lists no app whose revocation is open.
		enrolled.mockResolvedValue(ok(true));
		const revoked = revokeDispatchApp('shop.example', 'pk', 'secret');
		run.resolve(ran());
		await resumed;
		const result = await revoked;
		expect(result.isErr() && isSignedElsewhere(result.error)).toBe(true);
		expect(result.isErr() && isRevocationKept(result.error)).toBe(true);
		expect((await enrolledDispatchApps('pk')).apps).toEqual([]);
		// The pubky's page has the button. Once this Ring manages it, a run sends the revocation.
		expect(pubkyData?.dispatchNotice).toBe('other');
	});

	describe('held up by another signer until this Ring takes the pubky over', () => {
		const listed = async (): Promise<string[]> => (await enrolledDispatchApps('pk:held')).apps;
		const readKey = async (): Promise<Result<string>> => ok('secret');
		beforeEach(async () => {
			// Within the hour after a run that went through.
			resume.mockReset().mockResolvedValue(ran());
			await resumeDispatch('pk:held', 'secret');
			resume.mockClear();
			// Native keeps it, and lists no app whose revocation is open.
			enrolled.mockResolvedValue(ok(true));
			jest.mocked(dispatchEnrolledApps).mockResolvedValue(ok([]));
			revoke.mockResolvedValueOnce(err(new Error('dispatch-refused/other-signer: x')));
			await revokeDispatchApp('shop.example', 'pk:held', 'secret');
			await resumeDispatchIfDue('pk:held', readKey);
			expect(resume).not.toHaveBeenCalled();
			expect(await listed()).toEqual([]);
			takeOverSigning.mockResolvedValueOnce(ok({ state: 'signing', reconnect: [] }));
			await restoreDispatch('pk:held', 'secret', 'takeOver');
		});

		it('is listed again after that, and goes out with the next check', async () => {
			expect(await listed()).toEqual(['shop.example']);
			resume.mockImplementationOnce(async () => {
				enrolled.mockResolvedValue(ok(false));
				return ran();
			});
			await resumeDispatchIfDue('pk:held', readKey);
			expect(resume).toHaveBeenCalledTimes(1);
			expect(await listed()).toEqual([]);
			expect(pubkyData?.dispatchRevoking).toEqual([]);
		});

		it('can be tried again when the run fails', async () => {
			resume.mockResolvedValueOnce(ran('dispatch-pending/retry: offline'));
			await resumeDispatch('pk:held', 'secret');
			expect(await listed()).toEqual(['shop.example']);
			revoke.mockResolvedValueOnce(ok(true));
			expect((await revokeDispatchApp('shop.example', 'pk:held', 'secret')).isOk()).toBe(true);
			expect(await listed()).toEqual([]);
		});
	});

	it('goes on when that could not be saved', async () => {
		jest.mocked(flushStore).mockRejectedValueOnce(new Error('disk full'));
		revoke.mockResolvedValueOnce(ok(true));
		expect((await revokeDispatchApp('shop.example', 'pk', 'secret')).isOk()).toBe(true);
	});
});

describe('a revocation during a run', () => {
	const busy = err<boolean>(new Error('dispatch-pending/retry: signer: the store is in use'));
	const settle = (): Promise<unknown> => new Promise(resolve => setImmediate(resolve));
	let run: PromiseWithResolvers<Awaited<ReturnType<typeof dispatchResume>>>;
	let resumed: Promise<unknown>;
	beforeEach(async () => {
		readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
		run = Promise.withResolvers();
		resume.mockReturnValueOnce(run.promise);
		resumed = resumeDispatch('pk', 'secret');
		await settle();
		enrolled.mockResolvedValue(ok(false));
		jest.mocked(dispatchEnrolledApps).mockResolvedValue(ok([]));
	});

	it('is recorded at once, and done once the Dispatch took it', async () => {
		const steps: string[] = [];
		// As the native calls do: a revocation is recorded before it needs the signer, which the run
		// has, and a run looks for one before each grant.
		revoke.mockImplementationOnce(async () => {
			steps.push('recorded');
			return busy;
		});
		resume.mockImplementationOnce(async () => {
			steps.push('revoked at the Dispatch');
			return ran();
		});
		const revoked = revokeDispatchApp('to.bitkit', 'pk', 'secret').finally(() => steps.push('answered'));
		await settle();
		expect(steps).toEqual(['recorded']);
		steps.push('run ended');
		run.resolve(ran());
		const result = await revoked;
		expect(result.isOk() && result.value).toBe(true);
		await resumed;
		expect(steps).toEqual(['recorded', 'run ended', 'revoked at the Dispatch', 'answered']);
		expect(pubkyData?.dispatchKeptAt).toBeUndefined();
	});

	it('is done also when it is answered only after the run', async () => {
		const answer = Promise.withResolvers<Awaited<ReturnType<typeof dispatchRevokeApp>>>();
		revoke.mockReturnValueOnce(answer.promise);
		resume.mockResolvedValue(ran());
		const revoked = revokeDispatchApp('to.bitkit', 'pk', 'secret');
		await settle();
		run.resolve(ran());
		await resumed;
		answer.resolve(busy);
		expect((await revoked).isOk()).toBe(true);
		expect(resume).toHaveBeenCalledTimes(2);
	});

	it('is sent once by client ID, so an approval the user gave the app meanwhile stays', async () => {
		revoke.mockResolvedValueOnce(busy).mockResolvedValue(ok(true));
		resume.mockResolvedValue(ran());
		// The app has its new approval by then: native lists no app whose revocation is still open.
		enrolled.mockResolvedValue(ok(true));
		jest.mocked(dispatchEnrolledApps).mockResolvedValue(ok(['to.bitkit']));
		const revoked = revokeDispatchApp('to.bitkit', 'pk', 'secret');
		await settle();
		run.resolve(ran());
		expect((await revoked).isOk()).toBe(true);
		expect(revoke).toHaveBeenCalledTimes(1);
		expect(pubkyData?.dispatchRevoking).toEqual([]);
		await resumed;
	});

	it.each([
		['the signer has work left', ran('dispatch-pending/retry: offline')],
		['an approval has to wait', ran(null, approvalThat('pending', 'dispatch-pending/retry: x', 'app'))],
	])('is done also when only something else in the run that sent it failed: %s', async (_, answer) => {
		revoke.mockResolvedValueOnce(busy);
		resume.mockResolvedValue(answer);
		const revoked = revokeDispatchApp('to.bitkit', 'pk', 'secret');
		run.resolve(ran());
		expect((await revoked).isOk()).toBe(true);
		await resumed;
	});

	it('says nothing of an approval when none was kept', async () => {
		revoke.mockResolvedValueOnce(busy);
		// The work of the signer itself needs the update.
		resume.mockResolvedValue(ran('dispatch-refused/update-required: x'));
		const revoked = revokeDispatchApp('to.bitkit', 'pk', 'secret');
		run.resolve(ran());
		expect((await revoked).isOk()).toBe(true);
		await resumed;
		expect(showToast).not.toHaveBeenCalled();
	});

	it('says, too, that an approval kept before needs an update of Ring', async () => {
		pubkyData = { name: 'Alice' };
		revoke.mockResolvedValueOnce(busy);
		resume.mockResolvedValue(ran('dispatch-refused/update-required: x', dropped()));
		const revoked = revokeDispatchApp('to.bitkit', 'pk', 'secret');
		run.resolve(ran());
		expect((await revoked).isOk()).toBe(true);
		await resumed;
		expect(jest.mocked(showToast).mock.calls).toEqual([
			[{ type: 'error', title: 'Alice', description: 'auth.dispatchRefused.update-required' }],
		]);
	});

	it('has what the runs say wait for the result of the sheet, and shows one after the other', async () => {
		pubkyData = { name: 'Alice' };
		revoke.mockResolvedValueOnce(busy);
		resume.mockResolvedValue(ran(null, dropped('dispatch-refused/update-required: x', 'other.example')));
		const release = holdMessages();
		const revoked = revokeDispatchApp('to.bitkit', 'pk', 'secret');
		run.resolve(ran(null, dropped('dispatch-refused/label-taken: shop.example')));
		expect((await revoked).isOk()).toBe(true);
		await resumed;
		const taken = 'auth.dispatchRefused.label-taken {"app":"shop.example"}';
		const other = holdMessages();
		release({ durationMs: 8000 });
		jest.advanceTimersByTime(8499);
		expect(shownTexts()).toEqual([]);
		jest.advanceTimersByTime(1);
		// Another sheet is still at work.
		expect(shownTexts()).toEqual([]);
		other();
		// This one stays longer, too.
		jest.advanceTimersByTime(8499);
		expect(shownTexts()).toEqual([taken]);
		jest.advanceTimersByTime(1);
		expect(shownTexts()).toEqual([taken, 'auth.dispatchRefused.update-required']);
	});

	it('leaves nothing to try when the run that sent it goes through', async () => {
		pubkyData = { dispatchKeptAt: Date.now(), dispatchKeptUntried: true };
		revoke.mockResolvedValueOnce(busy);
		// The one under way fails, and doesn't count for that.
		resume.mockResolvedValue(ran());
		const revoked = revokeDispatchApp('to.bitkit', 'pk', 'secret');
		run.resolve(ran('dispatch-pending/retry: offline'));
		expect((await revoked).isOk()).toBe(true);
		await resumed;
		expect(pubkyData?.dispatchKeptUntried).toBeUndefined();
	});

	it('needs an update of Ring when the run that sent it says so', async () => {
		revoke.mockResolvedValueOnce(busy);
		resume.mockResolvedValue(ran('dispatch-refused/update-required: x'));
		enrolled.mockResolvedValue(ok(true));
		const revoked = revokeDispatchApp('to.bitkit', 'pk', 'secret');
		run.resolve(ran());
		const result = await revoked;
		expect(result.isErr() && isRingOutdated(result.error)).toBe(true);
		expect(pubkyData?.dispatchRevoking).toEqual(['to.bitkit']);
		// The sheet says it.
		expect(showToast).not.toHaveBeenCalled();
		await resumed;
	});

	it('needs the right time on this phone when the run that should send it says so', async () => {
		revoke.mockResolvedValueOnce(busy);
		resume.mockResolvedValue(ran('dispatch-pending/clock: x'));
		enrolled.mockResolvedValue(ok(true));
		const revoked = revokeDispatchApp('to.bitkit', 'pk', 'secret');
		run.resolve(ran());
		const result = await revoked;
		expect(result.isErr() && isClockOff(result.error)).toBe(true);
		// Kept for the next run all the same.
		expect(pubkyData?.dispatchRevoking).toEqual(['to.bitkit']);
		expect(pubkyData?.dispatchKeptAt).toEqual(expect.any(Number));
		await resumed;
	});

	it.each([
		['the Dispatch cannot be reached after it either', ran('dispatch-pending/retry: offline')],
		['a run went through that could not send it', ran()],
		['Ring cannot read its records after it', err<never>(new Error('dispatch-refused/store: x'))],
	])('is not done when %s', async (_, second) => {
		revoke.mockResolvedValueOnce(busy);
		resume.mockResolvedValue(second);
		enrolled.mockResolvedValue(ok(true));
		const revoked = revokeDispatchApp('to.bitkit', 'pk', 'secret');
		run.resolve(ran());
		const result = await revoked;
		// It is kept, whatever stopped the run.
		expect(result.isErr() && isRevocationKept(result.error)).toBe(true);
		expect(revoke).toHaveBeenCalledTimes(1);
		expect(pubkyData?.dispatchRevoking).toEqual(['to.bitkit']);
		// The next times Ring is opened, a run tries it.
		expect(pubkyData?.dispatchKeptAt).toEqual(expect.any(Number));
		await resumed;
	});
});

describe('an app native lists without its name', () => {
	const unnamed = 'dispatch-app:yyyyyyyyyyyyyyyyyyyyyyyyyy';
	const bitkit = { appId: 'ab'.repeat(16), clientId: 'bitkit.to' };
	const list = jest.mocked(dispatchEnrolledApps);
	const name = jest.mocked(dispatchNameApp);
	const shared = jest.mocked(listBitkitApps);
	const listed = (): Promise<EnrolledApps> => enrolledDispatchApps('pk:abc');

	beforeEach(() => {
		readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
		list.mockResolvedValue(ok(['shop.example', unnamed]));
		shared.mockResolvedValue([bitkit]);
		name.mockResolvedValue(ok(false));
	});

	it('gets the name that a Bitkit on this phone shares', async () => {
		const other = { appId: 'cd'.repeat(16), clientId: 'staging.bitkit.to' };
		shared.mockResolvedValue([other, bitkit]);
		name.mockImplementation(async appId => {
			if (appId !== bitkit.appId) return err(new Error('signer store: busy'));
			list.mockResolvedValue(ok(['bitkit.to', 'shop.example']));
			return ok(true);
		});
		expect(await listed()).toEqual({ apps: ['bitkit.to', 'shop.example'], isComplete: true });
		expect(shared).toHaveBeenCalledWith('abc');
		expect(name).toHaveBeenCalledWith(bitkit.appId, 'bitkit.to', 'abc', expect.any(String), 'a'.repeat(64));
	});

	it('is listed by its name also when another refresh named it first', async () => {
		const shares = [Promise.withResolvers<(typeof bitkit)[]>(), Promise.withResolvers<(typeof bitkit)[]>()];
		shares.forEach(({ promise }) => shared.mockReturnValueOnce(promise));
		// Native says that it changed something only to the first.
		name.mockResolvedValueOnce(ok(true)).mockResolvedValueOnce(ok(false));
		const older = listed();
		const newer = listed();
		await new Promise(resolve => setImmediate(resolve));
		// Both have read the list without the name.
		expect(list).toHaveBeenCalledTimes(2);
		list.mockResolvedValue(ok(['bitkit.to', 'shop.example']));
		shares.forEach(({ resolve }) => resolve([bitkit]));
		const named = { apps: ['bitkit.to', 'shop.example'], isComplete: true };
		expect(await Promise.all([older, newer])).toEqual([named, named]);
	});

	it('stays listed by its ID when no Bitkit on this phone has it', async () => {
		const byId = { apps: ['shop.example', unnamed], isComplete: true };
		expect(await listed()).toEqual(byId);
		shared.mockResolvedValue([]);
		list.mockClear();
		expect(await listed()).toEqual(byId);
		expect(list).toHaveBeenCalledTimes(1);
	});

	it('is all that Ring reads the shared apps for', async () => {
		list.mockResolvedValue(ok(['bitkit.to', 'shop.example']));
		await listed();
		list.mockResolvedValue(err(new Error('signer store: busy')));
		await listed();
		expect(shared).not.toHaveBeenCalled();
		expect(name).not.toHaveBeenCalled();
	});
});

describe('the apps that surely have Paykit access', () => {
	const list = jest.mocked(dispatchEnrolledApps);
	const unnamed = `dispatch-app:${'y'.repeat(26)}`;
	const record = (appId: string): string => `/pub/pubky-dispatch/v1/apps/${appId}.json:rw`;
	const grant = (client_id: string, issued_at: number, capabilities: string): GrantInfo => ({
		...{ grant_id: client_id, client_id, issued_at, expires_at: 9 },
		capabilities,
	});
	const known = (grants?: GrantInfo[]): Promise<string[]> =>
		knownDispatchApps(['late', 'shop.example', 'plain'], 'pk:abc', grants);

	beforeEach(() => {
		readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
		// Native says "enrolled" for every app, also for one that nobody has.
		enrolled.mockResolvedValue(ok(true));
	});

	it('are all those found enrolled, unless native says that of every app', async () => {
		enrolled.mockImplementation(async (id: string) => ok(id === 'late'));
		// One kept but not signed yet, or being revoked, isn't listed.
		list.mockResolvedValue(ok([]));
		expect(await known()).toEqual(['late', 'shop.example', 'plain']);
		readEntry.mockResolvedValue({ status: 'not_found' });
		expect(await known()).toEqual(['late', 'shop.example', 'plain']);
	});

	it('are then those it lists', async () => {
		list.mockResolvedValue(ok(['shop.example', unnamed]));
		expect(await known()).toEqual(['shop.example']);
		expect(list).toHaveBeenLastCalledWith('abc', expect.any(String), 'a'.repeat(64));
	});

	it('are none while Ring cannot read which', async () => {
		list.mockResolvedValue(err(new Error('signer store: busy')));
		expect(await known()).toEqual([]);
		enrolled.mockResolvedValue(err(new Error('signer store: busy')));
		expect(await known()).toEqual([]);
	});

	const grants = [
		// It asked for another app's record: the first grant tells whose it is.
		grant('late', 2, record('y'.repeat(26))),
		grant('shop.example', 1, `/pub/shop/:rw,${record('y'.repeat(26))}`),
		grant('plain', 1, '/pub/plain/:rw'),
	];

	it('include one without a name that its grant tells, as native does when it is revoked', async () => {
		list.mockResolvedValue(ok([unnamed]));
		expect(await known(grants)).toEqual(['shop.example']);
		// This grant is for the record of an app that native doesn't have.
		expect(await known([...grants, grant('plain', 1, record('b'.repeat(26)))])).toEqual(['shop.example']);
	});

	it('are those that the grants tell while a restore is unfinished, with none listed yet', async () => {
		list.mockResolvedValue(ok([]));
		expect(await known(grants)).toEqual(['shop.example']);
		expect(await known()).toEqual([]);
	});

	it('include one whose revocation is still open, though native lists it no more', async () => {
		pubkyData = { dispatchRevoking: ['shop.example'] };
		list.mockResolvedValue(ok([unnamed]));
		expect(await known()).toEqual(['shop.example']);
		// It is the last one without a name itself.
		list.mockResolvedValue(ok([]));
		expect(await known()).toEqual(['shop.example']);
		pubkyData = { dispatchRevoking: [unnamed] };
		list.mockResolvedValue(ok(['shop.example']));
		expect(await known()).toEqual(['shop.example']);
	});
});

describe('an app that whoever manages the pubky approved', () => {
	const read = jest.mocked(get);
	const own = '0a'.repeat(16);
	const another = 'cd'.repeat(16);
	const shopId = 'k3f9mq7x2bta8hncw1ygzdjr6e';
	// The App ID of the Bitkit on this phone, as its path has it and as Bitkit shares it.
	const bitkitId = '1ui67gx683i4nh5hmgbywkrkgc';
	const bitkit = { appId: '94ebee99fe3e6ba1737c59820a288a33', clientId: 'bitkit.to' };
	const grant = (client_id: string, capabilities: string, issued_at = 1): GrantInfo => ({
		...{ grant_id: `${client_id}${issued_at}`, client_id, issued_at, expires_at: 9 },
		capabilities,
	});
	const record = (appId: string): string => `/pub/pubky-dispatch/v1/apps/${appId}.json:rw`;
	const grants = [
		grant('shop.example', `/pub/shop/:rw,${record(shopId)}`),
		grant('bitkit.to', record(bitkitId)),
		grant('plain', '/pub/plain/:rw'),
		// It asked for the record of another app.
		grant('late', record(shopId), 2),
	];
	const base64Url = (value: Buffer | string): string => Buffer.from(value as string).toString('base64url');
	/** The public record of a pubky whose signer has this ID. */
	const identity = (signer: string, appIds = [shopId, bitkitId]): ReturnType<typeof ok<string>> => {
		const apps = appIds.map(app_id => ({ app_id, cert: 'x' }));
		const body = { signer: base64Url(Buffer.from(signer, 'hex')), apps, removed: [] };
		return ok(JSON.stringify({ body: base64Url(JSON.stringify(body)), sig: 'x' }));
	};
	const keep = (id: { status: string; value?: string }): void => {
		readEntry.mockImplementation(async ({ key }: { key: string }) =>
			key === 'dispatch-install-id:abc' ? id : { status: 'not_found' },
		);
	};
	// The apps that native knew here before that.
	let known: string[];
	/** After the grants of these apps were revoked. */
	const leftOf = (...clientIds: string[]): ReturnType<typeof leftAtDispatch> => {
		const revoked = grants.filter(({ client_id }) => clientIds.includes(client_id));
		return leftAtDispatch(revoked.map(({ grant_id }) => grant_id), 'pk:abc', grants, known);
	};

	beforeEach(() => {
		known = [];
		keep({ status: 'not_found' });
		read.mockResolvedValue(identity(another));
		jest.mocked(listBitkitApps).mockResolvedValue([bitkit]);
		jest.mocked(listBitkitSignerIds).mockResolvedValue([]);
	});

	it('keeps its access there, and the page of the pubky gets the button', async () => {
		expect(await leftOf('shop.example')).toBe('elsewhere');
		expect(read).toHaveBeenCalledWith('pubky://abc/pub/pubky-dispatch/v1/identity.json');
		expect(pubkyData?.dispatchNotice).toBe('other');
		pubkyData = {};
		// This Ring managed the pubky before.
		keep({ status: 'found', value: own });
		expect(await leftOf('plain', 'shop.example')).toBe('elsewhere');
		expect(pubkyData?.dispatchNotice).toBe('other');
	});

	it.each([
		['finds that this Ring does all the same', 'signing', undefined, 1],
		['finds that another one does', 'other', 'other', 2],
	] as const)('has the next run %s, as Ring does not check the record', async (_, state, notice, days) => {
		readEntry.mockImplementation(async ({ key }: { key: string }) => ({
			status: 'found',
			value: key === 'dispatch-install-id:abc' ? own : 'a'.repeat(64),
		}));
		installId.mockResolvedValue(ok(own));
		resume.mockReset();
		resume.mockResolvedValue(ran());
		restore.mockResolvedValue(ok({ state, reconnect: [] }));
		expect(await leftOf('shop.example')).toBe('elsewhere');
		expect(pubkyData?.dispatchNotice).toBe('other');
		const readKey = async (): Promise<Result<string>> => ok('secret');
		// A run of an earlier test is long ago.
		const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + (1 + days) * 24 * 60 * 60 * 1000);
		await resumeDispatchIfDue('pk:abc', readKey);
		expect(pubkyData?.dispatchNotice).toBe(notice);
		await resumeDispatchIfDue('pk:abc', readKey);
		clock.mockRestore();
		// Once is enough.
		expect(restore).toHaveBeenCalledTimes(1);
		expect(resume).toHaveBeenCalledTimes(1);
	});

	it('has the next run check who does also in a Ring that never approved an app', async () => {
		installId.mockResolvedValue(ok(undefined));
		restore.mockReset();
		restore.mockResolvedValue(ok({ state: 'other', reconnect: [] }));
		const readKey = jest.fn(async (): Promise<Result<string>> => ok('secret'));
		const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 24 * 60 * 60 * 1000);
		await resumeDispatchIfDue('pk:abc', readKey);
		expect(readKey).not.toHaveBeenCalled();
		expect(await leftOf('shop.example')).toBe('elsewhere');
		expect(await resumeDispatchIfDue('pk:abc', readKey)).toBe(true);
		expect(await resumeDispatchIfDue('pk:abc', readKey)).toBe(false);
		clock.mockRestore();
		expect(restore).toHaveBeenCalledTimes(1);
		expect(pubkyData).toEqual({ dispatchNotice: 'other' });
	});

	describe('keeps the button, and stays one for the next revocation, while the check', () => {
		const readKey = async (): Promise<Result<string>> => ok('secret');
		const settle = (): Promise<unknown> => new Promise(resolve => setImmediate(resolve));
		const DAY = 24 * 60 * 60 * 1000;
		let clock: jest.SpyInstance;
		let days = 8;
		beforeEach(async () => {
			readEntry.mockImplementation(async ({ key }: { key: string }) => ({
				status: 'found',
				value: key === 'dispatch-install-id:abc' ? own : 'a'.repeat(64),
			}));
			installId.mockResolvedValue(ok(own));
			restore.mockReset();
			resume.mockReset();
			resume.mockResolvedValue(ran());
			// A run of an earlier test is long ago.
			days += 2;
			clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + days * DAY);
			expect(await leftOf('shop.example')).toBe('elsewhere');
		});
		afterEach(() => clock.mockRestore());

		it.each([
			'dispatch-pending/retry: offline',
			'dispatch-pending/clock: 2020',
			'dispatch-refused/restore: x',
			'dispatch-refused/update-required: x',
		])('gets no answer: %s', async failure => {
			restore.mockResolvedValue(err(new Error(failure)));
			for (let run = 1; run < 3; run += 1) {
				expect(await resumeDispatchIfDue('pk:abc', readKey)).toBe(true);
				// It comes again with the next run.
				expect(restore).toHaveBeenCalledTimes(run);
				expect(pubkyData?.dispatchNotice).toBe('other');
				expect(await leftOf('shop.example')).toBe('elsewhere');
			}
			restore.mockResolvedValue(ok({ state: 'signing', reconnect: [] }));
			await resumeDispatchIfDue('pk:abc', readKey);
			expect(pubkyData).toEqual({ dispatchNotice: undefined });
			// Nothing is left to check.
			clock.mockReturnValue(Date.now() + DAY);
			await resumeDispatchIfDue('pk:abc', readKey);
			expect(restore).toHaveBeenCalledTimes(3);
		});

		it('is still under way', async () => {
			const answer = Promise.withResolvers<Awaited<ReturnType<typeof dispatchRestore>>>();
			restore.mockReturnValueOnce(answer.promise);
			const run = resumeDispatchIfDue('pk:abc', readKey);
			await settle();
			const during = pubkyData;
			const left = await leftOf('shop.example');
			answer.resolve(ok({ state: 'none', reconnect: [] }));
			await run;
			expect(restore).toHaveBeenCalledTimes(1);
			expect(left).toBe('elsewhere');
			// Closed then, Ring asks again after the next start.
			expect(during).toMatchObject({ dispatchNotice: 'other', dispatchNoticeUnchecked: true });
			expect(pubkyData).toEqual({ dispatchNotice: undefined });
		});

		it('cannot open the records of Ring', async () => {
			readEntry.mockResolvedValue({ status: 'error', locked: true, error: new Error('locked') });
			expect((await restoreDispatch('pk:abc', 'secret')).isErr()).toBe(true);
			expect(pubkyData?.dispatchNotice).toBe('other');
		});

		it('cannot tell whether that one was this Ring before', async () => {
			keep({ status: 'error' });
			const inStore = readEntry.getMockImplementation();
			readEntry.mockImplementation(async (entry: { key: string }) =>
				entry.key.startsWith('dispatch-install-id') ? inStore?.(entry) : { status: 'found', value: 'a'.repeat(64) },
			);
			restore.mockResolvedValue(ok({ state: 'other', reconnect: [] }));
			await resumeDispatchIfDue('pk:abc', readKey);
			expect(pubkyData).toMatchObject({ dispatchNotice: 'other', dispatchNoticeUnchecked: true });
		});

		it('fails after a revocation found out that another one does', async () => {
			const answer = Promise.withResolvers<Awaited<ReturnType<typeof dispatchRestore>>>();
			restore.mockReturnValueOnce(answer.promise);
			const run = resumeDispatchIfDue('pk:abc', readKey);
			await settle();
			revoke.mockResolvedValueOnce(err(new Error('dispatch-refused/other-signer: x')));
			await revokeDispatchApp('shop.example', 'pk:abc', 'secret');
			answer.resolve(err(new Error('dispatch-pending/retry: offline')));
			await run;
			expect(pubkyData?.dispatchNotice).toBe('other');
		});

		it('is that of an approval, which gets no answer', async () => {
			pubkyData = { dispatchNotice: 'other' };
			installId.mockResolvedValue(ok(undefined));
			restore.mockResolvedValue(err(new Error('dispatch-pending/retry: offline')));
			expect((await openDispatchStore('pk:abc', 'secret')).isErr()).toBe(true);
			expect(pubkyData?.dispatchNotice).toBe('other');
			expect(await leftOf('shop.example')).toBe('elsewhere');
		});
	});

	it.each([
		['knew before', 'lost', 'unknown', 0],
		['finds only then', undefined, 'elsewhere', 1],
	] as const)('is settled by the next run when the Dispatch lost the account, which Ring %s', async (...row) => {
		const [, dispatchNotice, left, looks] = row;
		const lost = err<never>(new Error('dispatch-refused/account-lost: x'));
		readEntry.mockImplementation(async ({ key }: { key: string }) => ({
			status: 'found',
			value: key === 'dispatch-install-id:abc' ? own : 'a'.repeat(64),
		}));
		restore.mockReset();
		restore.mockResolvedValue(lost);
		resume.mockReset();
		resume.mockResolvedValue(ran('dispatch-refused/account-lost: x'));
		pubkyData = { dispatchNotice };
		// The record still names another one.
		expect(await leftOf('shop.example')).toBe(left);
		expect(pubkyData?.dispatchNotice).toBe(left === 'elsewhere' ? 'other' : 'lost');
		const readKey = async (): Promise<Result<string>> => ok('secret');
		let days = 5;
		const today = Date.now();
		const clock = jest.spyOn(Date, 'now').mockImplementation(() => today + days * 24 * 60 * 60 * 1000);
		for (let run = 0; run < 2; run += 1) {
			days += 1;
			expect(await resumeDispatchIfDue('pk:abc', readKey)).toBe(true);
			// The pubky's page offers to set it up again.
			expect(pubkyData?.dispatchNotice).toBe('lost');
			expect(await leftOf('shop.example')).toBe('unknown');
		}
		clock.mockRestore();
		expect(restore).toHaveBeenCalledTimes(looks);
		expect(takeOverSigning).not.toHaveBeenCalled();
	});

	it.each([
		['the record', () => read.mockResolvedValue(err('offline'))],
		['its own ID', () => keep({ status: 'error' })],
	])('is not said to be gone while Ring cannot read %s', async (_, fail) => {
		fail();
		expect(await leftOf('shop.example')).toBe('unknown');
		expect(pubkyData?.dispatchNotice).toBeUndefined();
		pubkyData = { dispatchNotice: 'other' };
		expect(await leftOf('shop.example')).toBe('elsewhere');
		// Whether that take-over got through or not, it didn't revoke the app.
		pubkyData = { dispatchNotice: 'takeover-failed' };
		expect(await leftOf('shop.example')).toBe('elsewhere');
		expect(pubkyData.dispatchNotice).toBe('takeover-failed');
	});

	it.each([
		['is not one that this Ring could revoke itself', true, undefined, 'retry'],
		['can still be one that this Ring did not approve', false, 'elsewhere', 'takeover-failed'],
	])('%s after a take-over that failed', async (_, wasRevoked, left, notice) => {
		readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
		jest.mocked(dispatchEnrolledApps).mockResolvedValue(ok(wasRevoked ? ['shop.example'] : []));
		pubkyData = { dispatchNotice: 'takeover-failed' };
		revoke.mockResolvedValueOnce(ok(wasRevoked));
		read.mockResolvedValue(err('offline'));
		expect((await revokeDispatchApp('shop.example', 'pk:abc', 'secret')).isOk()).toBe(true);
		expect(pubkyData?.dispatchNotice).toBe(notice);
		known = ['shop.example'];
		expect(await leftOf('shop.example')).toBe(left);
	});

	/** Ring's records can be read, and native says who manages the pubky when Ring asks with its own ID. */
	const nativeSays = (state: string, reconnect: string[] = []): void => {
		readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
		installId.mockResolvedValue(ok(own));
		restore.mockReset();
		restore.mockResolvedValue(ok({ state, reconnect }));
		// Nor does native list an app that an unfinished take-over brought, or one that is being revoked.
		jest.mocked(dispatchEnrolledApps).mockResolvedValue(ok([]));
	};

	describe.each(['other', 'takeover-failed'] as const)('that native calls revoked without having listed it (%s)', dispatchNotice => {
		const offline = err<never>(new Error('dispatch-pending/retry: offline'));
		const revokeShop = (): Promise<Result<boolean>> => revokeDispatchApp('shop.example', 'pk:abc', 'secret');
		beforeEach(() => {
			pubkyData = { dispatchNotice };
			known = ['shop.example'];
			read.mockResolvedValue(err('offline'));
		});

		it.each([
			['at the first try', []],
			['when it is tried again', [offline]],
		])('is not one that this Ring revoked itself %s', async (_, before) => {
			nativeSays('signing', ['app']);
			for (const answer of [...before, ok(true)]) {
				revoke.mockResolvedValueOnce(answer);
				await revokeShop();
			}
			expect(restore.mock.calls).toEqual([['secret', expect.any(String), 'a'.repeat(64), own]]);
			expect(pubkyData).toMatchObject({ dispatchNotice: undefined, dispatchReconnect: ['app'] });
			expect(await leftOf('shop.example')).toBeUndefined();
			expect(takeOverSigning).not.toHaveBeenCalled();
		});

		it('is still one when Ring only dropped a request of it that was not signed yet', async () => {
			nativeSays('other');
			revoke.mockResolvedValueOnce(ok(true));
			expect((await revokeShop()).isOk()).toBe(true);
			expect(pubkyData?.dispatchNotice).toBe(dispatchNotice);
			expect(await leftOf('shop.example')).toBe('elsewhere');
		});

		it('is still one while Ring cannot tell who manages the pubky, which it finds out later', async () => {
			nativeSays('signing');
			restore.mockResolvedValueOnce(offline);
			takeOverSigning.mockResolvedValue(ok({ state: 'signing', reconnect: [] }));
			resume.mockReset();
			resume.mockResolvedValue(ran());
			revoke.mockResolvedValueOnce(ok(true));
			expect((await revokeShop()).isOk()).toBe(true);
			expect(pubkyData?.dispatchNotice).toBe(dispatchNotice);
			expect(await leftOf('shop.example')).toBe('elsewhere');
			// The next run finds out. After a take-over that failed, the next start goes on with that.
			expect(pubkyData?.dispatchNoticeUnchecked).toBe(dispatchNotice === 'other' ? true : undefined);
			await resumeDispatch('pk:abc', 'secret');
			expect(pubkyData?.dispatchNotice).toBeUndefined();
			expect(await leftOf('shop.example')).toBeUndefined();
		});
	});

	describe('after a revocation that went through, but left it open who manages the pubky', () => {
		const revokeShop = (): Promise<Result<boolean>> => {
			revoke.mockResolvedValueOnce(ok(true));
			return revokeDispatchApp('shop.example', 'pk:abc', 'secret');
		};

		it.each(['other', 'takeover-failed', 'lost'] as const)('waits 5 seconds at most for that (%s)', async dispatchNotice => {
			pubkyData = { dispatchNotice };
			nativeSays('signing');
			const answer = Promise.withResolvers<Awaited<ReturnType<typeof dispatchRestore>>>();
			restore.mockReset();
			restore.mockReturnValueOnce(answer.promise);
			const results: boolean[] = [];
			const revoked = revokeShop().then(result => results.push(result.isOk()));
			await jest.advanceTimersByTimeAsync(4999);
			const before = [...results];
			await jest.advanceTimersByTimeAsync(1);
			const after = [...results];
			// Closed now, the next run asks again. After a take-over that failed, the next start does.
			const during = pubkyData;
			// It still counts when it comes.
			answer.resolve(ok({ state: 'signing', reconnect: [] }));
			await revoked;
			await new Promise(resolve => setImmediate(resolve));
			expect([before, after]).toEqual([[], [true]]);
			expect(during).toMatchObject({ dispatchNotice });
			expect(during?.dispatchNoticeUnchecked).toBe(dispatchNotice === 'other' ? true : undefined);
			expect(pubkyData).toMatchObject({ dispatchNotice: undefined, dispatchNoticeUnchecked: undefined });
		});

		it('does not hold the next revocation longer than that, nor count when the answer comes after it', async () => {
			pubkyData = { dispatchNotice: 'other' };
			nativeSays('signing');
			const answer = Promise.withResolvers<Awaited<ReturnType<typeof dispatchRestore>>>();
			restore.mockReset();
			restore.mockReturnValueOnce(answer.promise);
			const first = revokeShop();
			await jest.advanceTimersByTimeAsync(5000);
			expect((await first).isOk()).toBe(true);
			// Native is still at it.
			const busy = err<never>(new Error('dispatch-pending/retry: busy'));
			enrolled.mockResolvedValue(ok(true));
			revoke.mockResolvedValueOnce(busy).mockResolvedValueOnce(busy);
			resume.mockReset();
			resume.mockResolvedValue(busy);
			const kept: boolean[] = [];
			const revokeNext = async (clientId: string): Promise<void> => {
				const result = await revokeDispatchApp(clientId, 'pk:abc', 'secret');
				kept.push(result.isErr() && isRevocationKept(result.error));
			};
			revokeNext('next.example').then(() => revokeNext('last.example'));
			await jest.advanceTimersByTimeAsync(0);
			const atOnce = [...kept];
			// Nor may a wipe start before native is done.
			const wipeKeys = jest.fn(async () => ok(undefined));
			const wiped = wipeDispatchStore(wipeKeys);
			await jest.advanceTimersByTimeAsync(5000);
			const wipes = wipeKeys.mock.calls.length;
			answer.resolve(ok({ state: 'signing', reconnect: [] }));
			await wiped;
			expect(atOnce).toEqual([true, true]);
			expect([wipes, wipeKeys.mock.calls.length]).toEqual([0, 1]);
			expect(pubkyData).toMatchObject({ dispatchNotice: 'other', dispatchNoticeUnchecked: true });
		});

		const busyNative = err<never>(new Error('dispatch-pending/retry: busy'));
		it.each<[string, jest.Mock, unknown, () => Promise<Result<unknown>>]>([
			['a take-over', takeOverSigning, ok({ state: 'signing', reconnect: [] }), () =>
				restoreDispatch('pk:abc', 'secret', 'takeOver')],
			['an approval', approve, ok(undefined), async () => {
				await dispatchTurn('pk:abc');
				const store = { dir: '/docs/dispatch-signer', key: 'a'.repeat(64) };
				return approveDispatchEnrollment('pubkyauth://x', 'pk:abc', 'secret', store, {} as DispatchEnrollmentReview);
			}],
			['a run', resume, ran(), () => resumeDispatch('pk:abc', 'secret')],
		])('has %s wait for it, which native refuses until then', async (_, native, done, start) => {
			pubkyData = { dispatchNotice: 'other' };
			nativeSays('signing');
			const answer = Promise.withResolvers<Awaited<ReturnType<typeof dispatchRestore>>>();
			restore.mockReset();
			restore.mockReturnValueOnce(answer.promise).mockResolvedValue(ok({ state: 'signing', reconnect: [] }));
			let isBusy = true;
			native.mockReset();
			native.mockImplementation(async () => (isBusy ? busyNative : done));
			const revoked = revokeShop();
			await jest.advanceTimersByTimeAsync(5000);
			expect((await revoked).isOk()).toBe(true);
			const next = start();
			await jest.advanceTimersByTimeAsync(24_999);
			isBusy = false;
			answer.resolve(ok({ state: 'signing', reconnect: [] }));
			expect((await next).isOk()).toBe(true);
			expect(native).toHaveBeenCalledTimes(1);
			expect(pubkyData?.dispatchNotice).toBeUndefined();
		});

		it.each<[string, DispatchNotice, () => Promise<unknown>]>([
			['that another one manages the pubky', 'other', () => {
				restore.mockResolvedValue(ok({ state: 'other', reconnect: [] }));
				return restoreDispatch('pk:abc', 'secret');
			}],
			['that the account is lost', 'lost', () => {
				restore.mockResolvedValue(err(new Error('dispatch-refused/account-lost: x')));
				resume.mockReset();
				resume.mockResolvedValue(ran('dispatch-refused/account-lost: x'));
				return resumeDispatch('pk:abc', 'secret');
			}],
		])('has the others wait 30 seconds at most, and does not count when one finds %s', async (_, notice, start) => {
			pubkyData = { dispatchNotice: 'other' };
			nativeSays('signing');
			const answer = Promise.withResolvers<Awaited<ReturnType<typeof dispatchRestore>>>();
			restore.mockReset();
			restore.mockReturnValueOnce(answer.promise);
			const revoked = revokeShop();
			await jest.advanceTimersByTimeAsync(5000);
			await revoked;
			// The ID of the signer here takes too long, too.
			const id = Promise.withResolvers<Awaited<ReturnType<typeof dispatchInstallId>>>();
			installId.mockReturnValueOnce(id.promise);
			answer.resolve(ok({ state: 'signing', reconnect: ['app'] }));
			await jest.advanceTimersByTimeAsync(0);
			let isThrough = false;
			const next = start().then(() => {
				isThrough = true;
			});
			await jest.advanceTimersByTimeAsync(24_999);
			const before = isThrough;
			await jest.advanceTimersByTimeAsync(1);
			await next;
			id.resolve(ok(own));
			await new Promise(resolve => setImmediate(resolve));
			expect(before).toBe(false);
			expect(pubkyData?.dispatchNotice).toBe(notice);
			expect(pubkyData?.dispatchReconnect).toBeUndefined();
		});

		it('asks nothing more when another call signed while the ID of the signer here took too long', async () => {
			pubkyData = { dispatchNotice: 'other' };
			nativeSays('other');
			// The first is for the revocation itself.
			const id = Promise.withResolvers<Awaited<ReturnType<typeof dispatchInstallId>>>();
			installId.mockResolvedValueOnce(ok(own)).mockReturnValueOnce(id.promise);
			const revoked = revokeShop();
			await jest.advanceTimersByTimeAsync(5000);
			await revoked;
			const next = restoreDispatch('pk:abc', 'secret');
			await jest.advanceTimersByTimeAsync(25_000);
			await next;
			id.resolve(ok(own));
			await new Promise(resolve => setImmediate(resolve));
			expect(restore).toHaveBeenCalledTimes(1);
			// The answer of that one stays.
			expect(pubkyData).toMatchObject({ dispatchNotice: 'other', dispatchNoticeUnchecked: undefined });
		});

		it('does not hold the next revocation longer than that either when it had to wait for its turn', async () => {
			pubkyData = { dispatchNotice: 'other' };
			nativeSays('signing');
			const answer = Promise.withResolvers<Awaited<ReturnType<typeof dispatchRestore>>>();
			restore.mockReset();
			restore.mockReturnValueOnce(answer.promise);
			resume.mockReset();
			resume.mockResolvedValue(busyNative);
			const before = Promise.withResolvers<Awaited<ReturnType<typeof dispatchResume>>>();
			resume.mockReturnValueOnce(before.promise);
			const run = resumeDispatch('pk:abc', 'secret');
			await jest.advanceTimersByTimeAsync(0);
			const revoked = revokeShop();
			await jest.advanceTimersByTimeAsync(4000);
			before.resolve(err(new Error('dispatch-pending/retry: offline')));
			await run;
			await jest.advanceTimersByTimeAsync(1000);
			expect((await revoked).isOk()).toBe(true);
			enrolled.mockResolvedValue(ok(true));
			revoke.mockResolvedValueOnce(busyNative);
			let isThrough = false;
			const next = revokeDispatchApp('next.example', 'pk:abc', 'secret').then(() => {
				isThrough = true;
			});
			await jest.advanceTimersByTimeAsync(0);
			const atOnce = isThrough;
			answer.resolve(ok({ state: 'signing', reconnect: [] }));
			await next;
			expect(restore).toHaveBeenCalledTimes(1);
			expect(atOnce).toBe(true);
		});

		it('leaves it to the next run when what is before it takes too long', async () => {
			pubkyData = { dispatchNotice: 'other' };
			nativeSays('signing');
			resume.mockReset();
			resume.mockResolvedValue(ran());
			const before = Promise.withResolvers<Awaited<ReturnType<typeof dispatchResume>>>();
			resume.mockReturnValueOnce(before.promise);
			const run = resumeDispatch('pk:abc', 'secret');
			await jest.advanceTimersByTimeAsync(0);
			const revoked = revokeShop();
			await jest.advanceTimersByTimeAsync(5000);
			expect((await revoked).isOk()).toBe(true);
			expect(pubkyData).toMatchObject({ dispatchNotice: 'other', dispatchNoticeUnchecked: true });
			before.resolve(err(new Error('dispatch-pending/retry: offline')));
			await run;
			await dispatchTurn('pk:abc');
			expect(restore).not.toHaveBeenCalled();
		});

		it.each(['other', 'confirm'])('has the page offer to take over an account that another one started again (%s)', async state => {
			pubkyData = { dispatchNotice: 'lost' };
			nativeSays(state);
			expect((await revokeShop()).isOk()).toBe(true);
			expect(pubkyData).toMatchObject({ dispatchNotice: 'other', dispatchNoticeUnchecked: undefined });
		});

		it.each([
			['cannot be read', err(new Error('signer store: busy'))],
			['is missing', ok(undefined)],
		])('has the next run ask when the ID of the signer here %s', async (_, id) => {
			pubkyData = { dispatchNotice: 'other' };
			nativeSays('signing');
			installId.mockResolvedValue(id);
			expect((await revokeShop()).isOk()).toBe(true);
			expect(restore).not.toHaveBeenCalled();
			expect(pubkyData).toMatchObject({ dispatchNotice: 'other', dispatchNoticeUnchecked: true });
		});
	});

	it('is still known to be one after a take-over that failed before it began', async () => {
		pubkyData = { dispatchNotice: 'other' };
		read.mockResolvedValue(err('offline'));
		readEntry.mockResolvedValue({ status: 'error' });
		expect((await restoreDispatch('pk:abc', 'secret', 'takeOver')).isErr()).toBe(true);
		expect(takeOverSigning).not.toHaveBeenCalled();
		expect(pubkyData.dispatchNotice).toBe('takeover-failed');
		expect(await leftOf('shop.example')).toBe('elsewhere');
	});

	it.each<[string, string | undefined, string[] | undefined, () => Promise<unknown>]>([
		['the record names it', another, [own], async () => identity(another)],
		['only the Bitkit on this phone says so', own, [own.toUpperCase()], async () => err('offline')],
		['it takes too long to read the record', own, [own], () => new Promise(() => undefined)],
		['neither can be read', undefined, undefined, async () => err('offline')],
		['there is none', undefined, [], async () => err('not found')],
	])('is found when %s', async (_, id, shared, file) => {
		jest.useFakeTimers();
		read.mockImplementation(file as typeof get);
		jest.mocked(listBitkitSignerIds).mockImplementation(async pubky => (pubky === 'abc' ? shared : []));
		const signer = signerNow('pk:abc');
		await jest.advanceTimersByTimeAsync(5000);
		expect(await signer).toBe(id);
		expect(read.mock.calls).toEqual([['pubky://abc/pub/pubky-dispatch/v1/identity.json']]);
	});

	it('is not said to be gone when the record takes too long', async () => {
		read.mockReturnValue(new Promise(() => undefined));
		const answers: Awaited<ReturnType<typeof leftOf>>[] = [];
		const ask = async (): Promise<void> => {
			leftOf('shop.example').then(left => answers.push(left));
			await jest.advanceTimersByTimeAsync(4999);
		};
		await ask();
		expect(answers).toEqual([]);
		await jest.advanceTimersByTimeAsync(1);
		pubkyData = { dispatchNotice: 'other' };
		await ask();
		await jest.advanceTimersByTimeAsync(1);
		expect(answers).toEqual(['unknown', 'elsewhere']);
	});

	it('is not said to be gone when the record names no apps', async () => {
		const body = base64Url(JSON.stringify({ signer: base64Url(Buffer.from(another, 'hex')) }));
		read.mockResolvedValue(ok(JSON.stringify({ body, sig: 'x' })));
		expect(await leftOf('shop.example')).toBe('unknown');
		pubkyData = { dispatchNotice: 'other' };
		expect(await leftOf('shop.example')).toBe('elsewhere');
	});

	describe('and that this Ring calls enrolled', () => {
		const signedOf = (...listed: string[]): Promise<string[]> => {
			jest.mocked(dispatchEnrolledApps).mockResolvedValue(ok(listed));
			return signedDispatchApps(['shop.example'], 'pk:abc', grants);
		};
		beforeEach(() => {
			readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
			enrolled.mockResolvedValue(ok(true));
			read.mockResolvedValue(err('offline'));
		});

		it.each([undefined, 'retry', 'clock', 'failed'] as const)(
			'can keep its access when only a request that was not signed went (%s)',
			async dispatchNotice => {
				pubkyData = { dispatchNotice };
				known = await signedOf();
				expect(await leftOf('shop.example')).toBe('unknown');
			},
		);

		it('has lost it when an approval was signed for it here', async () => {
			for (const name of ['shop.example', `dispatch-app:${shopId}`]) {
				known = await signedOf(name);
				expect(known).toEqual(['shop.example']);
				expect(await leftOf('shop.example')).toBeUndefined();
			}
			expect(await signedOf('plain', `dispatch-app:${bitkitId}`)).toEqual([]);
		});

		it('is not known to be signed while Ring cannot read that', async () => {
			jest.mocked(dispatchEnrolledApps).mockResolvedValue(err(new Error('signer store: busy')));
			expect(await signedDispatchApps(['shop.example'], 'pk:abc', grants)).toEqual([]);
			readEntry.mockResolvedValue({ status: 'not_found' });
			expect(await signedOf('shop.example')).toEqual([]);
			readEntry.mockResolvedValue({ status: 'error' });
			expect(await signedOf('shop.example')).toEqual([]);
		});
	});

	describe('and whose request here was not signed, so only its grant for data went', () => {
		const leftOfPlain = (): ReturnType<typeof leftAtDispatch> =>
			leftAtDispatch(['plain1'], 'pk:abc', grants, [], true);
		// No grant tells whose it is.
		const untold = 'y'.repeat(26);

		it('can keep its access when the record has an app that no grant tells, or cannot be read', async () => {
			read.mockResolvedValue(identity(another, [shopId, bitkitId, untold]));
			expect(await leftOfPlain()).toBe('unknown');
			read.mockResolvedValue(err('offline'));
			expect(await leftOfPlain()).toBe('unknown');
			expect(pubkyData).toEqual({});
		});

		it('has none when the grants tell all apps that the record has', async () => {
			expect(await leftOfPlain()).toBeUndefined();
		});

		it('can keep it also when the other app that went is the Bitkit on this phone, which manages the pubky', async () => {
			jest.mocked(listBitkitSignerIds).mockResolvedValue([another]);
			const both = ['plain1', 'bitkit.to1'];
			expect(await leftAtDispatch(both, 'pk:abc', grants, [], true)).toBeUndefined();
			read.mockResolvedValue(identity(another, [bitkitId, untold]));
			expect(await leftAtDispatch(both, 'pk:abc', grants, [], true)).toBe('unknown');
		});

		it('has none while this Ring manages the pubky, unless another one may by now', async () => {
			keep({ status: 'found', value: own });
			read.mockResolvedValue(identity(own, [shopId, bitkitId, untold]));
			expect(await leftOfPlain()).toBeUndefined();
			pubkyData = { dispatchNotice: 'other' };
			expect(await leftOfPlain()).toBe('unknown');
		});

		it('can keep it also when another app that went is known to be gone', async () => {
			pubkyData = {};
			read.mockResolvedValue(err('offline'));
			const both = ['plain1', 'shop.example1'];
			expect(await leftAtDispatch(both, 'pk:abc', grants, ['shop.example'], true)).toBe('unknown');
			expect(await leftAtDispatch(both, 'pk:abc', grants, ['shop.example'])).toBeUndefined();
		});
	});

	it('is one only until this Ring has revoked it while that manages the pubky', async () => {
		keep({ status: 'found', value: own });
		read.mockResolvedValue(identity(own));
		// Native doesn't know it, as before a restore.
		expect(await leftOf('shop.example')).toBe('unknown');
		// The record can be older than the revocation, or can't be read.
		known = ['shop.example'];
		expect(await leftOf('shop.example')).toBeUndefined();
		read.mockResolvedValue(err('offline'));
		expect(await leftOf('shop.example')).toBeUndefined();
		// Another app that went along, as with a suite.
		expect(await leftOf('shop.example', 'bitkit.to')).toBe('unknown');
		known = ['shop.example', 'bitkit.to'];
		expect(await leftOf('shop.example', 'bitkit.to')).toBeUndefined();
		expect(pubkyData?.dispatchNotice).toBeUndefined();
	});

	it.each(['retry', 'clock', 'failed'] as const)(
		'keeps its access while Ring has yet to ask who manages the pubky, which its record names (%s)',
		async dispatchNotice => {
			// It is the Bitkit on this phone.
			jest.mocked(listBitkitSignerIds).mockResolvedValue([another]);
			pubkyData = { dispatchNotice };
			expect(await leftOf('shop.example')).toBe('elsewhere');
			// The page of the pubky gets the button that the user hears of, and the next run still asks.
			expect(pubkyData).toMatchObject({ dispatchNotice: 'other', dispatchNoticeUnchecked: true });
		},
	);

	describe('while an app that was revoked before has yet to go', () => {
		const earlier = { clientId: 'earlier.example', grantIds: ['own'] };
		const offline = err(new Error('dispatch-pending/retry: offline'));
		/** The app signs itself in again before the Dispatch takes its revocation. */
		const signsIn = (clientId: string): RevokedApp => {
			const signedIn = { ...grant(clientId, '/pub/shop/:rw'), grant_id: 'signed-in' };
			jest.mocked(listAuthorizedGrants).mockResolvedValue(ok({ grants: [signedIn], sessionId: 'session' }));
			enrolled.mockImplementation(async (id: string) => ok(id === clientId));
			return { clientId, grantIds: ['signed-in'] };
		};
		beforeEach(() => {
			readEntry.mockImplementation(async ({ key }: { key: string }) => ({
				status: 'found',
				value: key === 'dispatch-install-id:abc' ? own : 'a'.repeat(64),
			}));
			installId.mockResolvedValue(ok(own));
			enrolled.mockResolvedValue(ok(false));
			jest.mocked(dispatchEnrolledApps).mockResolvedValue(ok([]));
			resume.mockReset().mockResolvedValue(ran());
			revoke.mockReset().mockResolvedValue(offline);
			pubkyData = { dispatchRevokedApps: [earlier], dispatchRevoking: ['earlier.example'] };
		});

		it.each(
			([undefined, 'retry', 'clock', 'failed'] as const).flatMap(notice => [
				[notice, 'signing'] as const,
				[notice, 'other'] as const,
			]),
		)('leaves that to native, not to the record of the pubky (%s, %s)', async (dispatchNotice, state) => {
			const dispatchRevokedApps = [{ ...earlier, grantIds: [] }];
			pubkyData = { ...pubkyData, dispatchNotice, dispatchRevokedApps };
			expect(await leftOf('shop.example')).toBe('elsewhere');
			expect(pubkyData).toMatchObject({
				dispatchNotice: 'other',
				dispatchNoticeUnchecked: true,
				dispatchRevokedApps,
			});
			const signedIn = signsIn('earlier.example');
			restore.mockResolvedValue(ok({ state, reconnect: [] }));
			await resumeDispatch('pk:abc', 'secret');
			expect(pubkyData?.dispatchNotice).toBe(state === 'other' ? 'other' : undefined);
			expect(pubkyData?.dispatchRevokedApps).toEqual(state === 'other' ? undefined : [signedIn]);
		});

		it('leaves it to native also when an approval is still kept', async () => {
			pubkyData = { ...pubkyData, dispatchKeptUntried: true };
			await leftOf('shop.example');
			expect(pubkyData?.dispatchRevokedApps).toEqual([earlier]);
			noteStopped('pk:abc', 'other');
			expect(pubkyData).toMatchObject({ dispatchNotice: 'other', dispatchNoticeUnchecked: true });
			expect(pubkyData?.dispatchRevokedApps).toBeUndefined();
		});

		it('has the next run ask when only the record says so', async () => {
			noteStopped('pk:abc', 'other', false);
			expect(pubkyData).toMatchObject({ dispatchNoticeUnchecked: true, dispatchRevokedApps: [earlier] });
			pubkyData = {};
			noteStopped('pk:abc', 'other', false);
			expect(pubkyData).toEqual({ dispatchNotice: 'other', dispatchNoticeUnsure: true });
		});

		it('leaves the next ones to another one that manages the pubky once native says so, unless Ring asks again', async () => {
			pubkyData = {};
			noteStopped('pk:abc', 'other', false);
			noteStopped('pk:abc', 'other');
			await revokeDispatchApp('shop.example', 'pk:abc', 'secret');
			expect(pubkyData?.dispatchRevokedApps).toBeUndefined();
			pubkyData = { dispatchNotice: 'other', dispatchNoticeUnchecked: true };
			await revokeDispatchApp('shop.example', 'pk:abc', 'secret');
			expect(pubkyData?.dispatchRevokedApps).toEqual([{ clientId: 'shop.example', grantIds: [] }]);
		});

		it.each([
			['signing', 40],
			['other', 41],
		] as const)('has a run ask native also when it is revoked after the record was read (%s)', async (state, day) => {
			pubkyData = {};
			// With nothing left to do for this Ring yet.
			noteStopped('pk:abc', 'other', false);
			await revokeDispatchApp('shop.example', 'pk:abc', 'secret');
			expect(pubkyData?.dispatchRevokedApps).toEqual([{ clientId: 'shop.example', grantIds: [] }]);
			const signedIn = signsIn('shop.example');
			restore.mockResolvedValue(ok({ state, reconnect: [] }));
			const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + day * 24 * 60 * 60 * 1000);
			const isRun = await resumeDispatchIfDue('pk:abc', async () => ok('secret'));
			clock.mockRestore();
			expect(isRun).toBe(true);
			expect(pubkyData?.dispatchNotice).toBe(state === 'other' ? 'other' : undefined);
			expect(pubkyData?.dispatchRevokedApps).toEqual(state === 'other' ? undefined : [signedIn]);
		});

		it('starts no run for a pubky that this Ring never managed before the user revokes an app, then one', async () => {
			pubkyData = {};
			installId.mockResolvedValue(ok(undefined));
			restore.mockReset().mockResolvedValue(ok({ state: 'other', reconnect: [] }));
			noteStopped('pk:abc', 'other', false);
			const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 50 * 24 * 60 * 60 * 1000);
			const run = (): Promise<boolean> => resumeDispatchIfDue('pk:abc', async () => ok('secret'));
			expect(await run()).toBe(false);
			await revokeDispatchApp('shop.example', 'pk:abc', 'secret');
			// Without the pause after what was kept, as nothing here can be sent.
			pubkyData = { ...pubkyData, dispatchKeptAt: undefined };
			expect(await run()).toBe(true);
			expect(await run()).toBe(false);
			clock.mockRestore();
			expect(restore).toHaveBeenCalledTimes(1);
			expect(pubkyData).toMatchObject({ dispatchNotice: 'other', dispatchRevokedApps: undefined });
		});

		it('notes the next ones as well until then, and keeps those that are tried again', async () => {
			await leftOf('shop.example');
			for (const app of ['next.example', 'earlier.example']) await revokeDispatchApp(app, 'pk:abc', 'secret');
			const noted = [{ clientId: 'next.example', grantIds: [] }, earlier];
			expect(pubkyData?.dispatchRevokedApps).toEqual(expect.arrayContaining(noted));
			expect(pubkyData?.dispatchRevokedApps).toHaveLength(2);
			revoke.mockResolvedValue(err(new Error('dispatch-refused/other-signer: x')));
			await revokeDispatchApp('next.example', 'pk:abc', 'secret');
			expect(pubkyData?.dispatchRevokedApps).toBeUndefined();
		});

		it('notes it again when native refuses to approve it anew', async () => {
			await leftOf('shop.example');
			approve.mockResolvedValueOnce(err(new Error('dispatch-refused/request: revoking')));
			const store = { dir: '/docs/dispatch-signer', key: 'a'.repeat(64) };
			const shown = { clientId: 'earlier.example' } as DispatchEnrollmentReview;
			await approveDispatchEnrollment('pubkyauth://x', 'pk:abc', 'secret', store, shown);
			expect(pubkyData?.dispatchRevokedApps).toEqual([earlier]);
		});

		it.each([
			// This install never managed the pubky, which doesn't say that another one does.
			['none', [earlier]],
			['other', undefined],
		] as const)('leaves it to what native finds after another revocation went through (%s)', async (state, left) => {
			await leftOf('shop.example');
			revoke.mockResolvedValue(ok(true));
			restore.mockResolvedValue(ok({ state, reconnect: [] }));
			await revokeDispatchApp('next.example', 'pk:abc', 'secret');
			expect(pubkyData?.dispatchNotice).toBe('other');
			expect(pubkyData?.dispatchRevokedApps).toEqual(left);
		});

		it('goes also when it is revoked while a take-over is open that then works', async () => {
			pubkyData = { dispatchNotice: 'takeover-failed' };
			await revokeDispatchApp('shop.example', 'pk:abc', 'secret');
			const signedIn = signsIn('shop.example');
			restore.mockReset().mockResolvedValue(ok({ state: 'signing', reconnect: [] }));
			await resumeDispatch('pk:abc', 'secret');
			expect(pubkyData?.dispatchNotice).toBeUndefined();
			expect(pubkyData?.dispatchRevokedApps).toEqual([signedIn]);
		});

		it('leaves it to the one that manages the pubky once native says so while a take-over is open', async () => {
			pubkyData = { ...pubkyData, dispatchNotice: 'takeover-failed' };
			revoke.mockResolvedValue(err(new Error('dispatch-refused/other-signer: x')));
			await revokeDispatchApp('earlier.example', 'pk:abc', 'secret');
			expect(pubkyData).toMatchObject({ dispatchNotice: 'takeover-failed', dispatchRevokedApps: [] });
		});

		it('leaves it to native also after a take-over failed twice', async () => {
			await leftOf('shop.example');
			takeOverSigning.mockReset().mockResolvedValue(offline);
			await restoreDispatch('pk:abc', 'secret', 'takeOver');
			expect(pubkyData).toMatchObject({ dispatchNotice: 'takeover-failed', dispatchRevokedApps: [earlier] });
			await revokeDispatchApp('earlier.example', 'pk:abc', 'secret');
			restore.mockReset().mockResolvedValue(err(new Error('dispatch-refused/restore: records')));
			await resumeDispatch('pk:abc', 'secret');
			expect(restore).toHaveBeenCalledTimes(1);
			expect(pubkyData).toMatchObject({
				dispatchNotice: 'other',
				dispatchNoticeUnchecked: true,
				dispatchRevokedApps: [earlier],
			});
		});
	});

	it('is not said to be gone or managed by another one while the account is lost', async () => {
		pubkyData = { dispatchNotice: 'lost' };
		expect(await leftOf('shop.example')).toBe('unknown');
		expect(pubkyData.dispatchNotice).toBe('lost');
	});

	it('leaves a take-over that failed to its next try', async () => {
		pubkyData = { dispatchNotice: 'takeover-failed' };
		expect(await leftOf('shop.example')).toBe('elsewhere');
		expect(pubkyData.dispatchNotice).toBe('takeover-failed');
	});

	it('is not said to be gone when this Ring took the pubky over meanwhile', async () => {
		const file = Promise.withResolvers<Awaited<ReturnType<typeof get>>>();
		read.mockReturnValueOnce(file.promise);
		takeOverSigning.mockResolvedValue(ok({ state: 'signing', reconnect: [] }));
		const left = leftOf('shop.example');
		await restoreDispatch('pk:abc', 'secret', 'takeOver');
		pubkyData = {};
		file.resolve(identity(another));
		expect(await left).toBe('unknown');
		expect(pubkyData?.dispatchNotice).toBeUndefined();
	});

	it('is known to be one only from before, but never said to be gone, while this Ring signs for the pubky', async () => {
		const call = Promise.withResolvers<Awaited<ReturnType<typeof dispatchApproveRequest>>>();
		approve.mockReturnValueOnce(call.promise);
		const store = { dir: '/docs/dispatch-signer', key: 'a'.repeat(64) };
		const shown = {} as DispatchEnrollmentReview;
		const approval = approveDispatchEnrollment('pubkyauth://x', 'pk:abc', 'secret', store, shown);
		expect(await leftOf('shop.example')).toBe('unknown');
		pubkyData = { dispatchNotice: 'other' };
		expect(await leftOf('shop.example')).toBe('elsewhere');
		call.resolve(ok(undefined));
		await approval;
	});

	it('is not one after it was revoked there', async () => {
		pubkyData = { dispatchNotice: 'other' };
		read.mockResolvedValue(identity(another, [bitkitId]));
		expect(await leftOf('shop.example')).toBeUndefined();
	});

	it('is none that has no access there, or only asked for the record of another app', async () => {
		expect(await leftOf('plain', 'late')).toBeUndefined();
		expect(read).not.toHaveBeenCalled();
	});

	it.each([
		['is one though a grant for data with its client ID stays', '/pub/shop/:rw', 'elsewhere'],
		['is none while another grant connects it', `/pub/more/:rw,${record(shopId)}`, undefined],
	])('%s', async (_, capabilities, left) => {
		const other = grant('shop.example', capabilities, 0);
		expect(await leftAtDispatch(['shop.example1'], 'pk:abc', [other, ...grants], [])).toBe(left);
		// It is one, too, once that grant goes as well.
		const both = ['shop.example0', 'shop.example1'];
		expect(await leftAtDispatch(both, 'pk:abc', [other, ...grants], [])).toBe('elsewhere');
	});

	it('is not the Bitkit on this phone when that manages the pubky itself', async () => {
		jest.mocked(listBitkitSignerIds).mockResolvedValue([another.toUpperCase()]);
		expect(await leftOf('bitkit.to')).toBeUndefined();
		expect(await leftOf('bitkit.to', 'shop.example')).toBe('elsewhere');
		expect(listBitkitApps).toHaveBeenCalledWith('abc');
		expect(listBitkitSignerIds).toHaveBeenCalledWith('abc');
	});

	it('is not said to be the Bitkit on this phone while Ring cannot read what that signs with', async () => {
		jest.mocked(listBitkitSignerIds).mockResolvedValue(undefined);
		expect(await leftOf('bitkit.to')).toBe('unknown');
		expect(await leftOf('shop.example')).toBe('elsewhere');
	});

	it('can be the Bitkit on this phone when another phone manages the pubky', async () => {
		jest.mocked(listBitkitSignerIds).mockResolvedValue([own]);
		expect(await leftOf('bitkit.to')).toBe('elsewhere');
		// It may be the one that does while Ring can't read who that is.
		read.mockResolvedValue(err('offline'));
		expect(pubkyData?.dispatchNotice).toBe('other');
		expect(await leftOf('bitkit.to')).toBe('unknown');
	});
});

it('finds and revokes an enrolled app with the saved key, and nothing without one', async () => {
	readEntry.mockResolvedValue({ status: 'not_found' });
	expect((await isDispatchAppEnrolled('to.bitkit', 'pk:abc')).isOk()).toBe(true);
	expect((await revokeDispatchApp('to.bitkit', 'pk', 'secret')).isOk()).toBe(true);
	expect(enrolled).not.toHaveBeenCalled();
	expect(revoke).not.toHaveBeenCalled();

	readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
	enrolled.mockResolvedValue(ok(true));
	revoke.mockResolvedValue(ok(true));
	await isDispatchAppEnrolled('to.bitkit', 'pk:abc');
	await revokeDispatchApp('to.bitkit', 'pk', 'secret');

	expect(enrolled).toHaveBeenCalledWith('to.bitkit', 'abc', expect.any(String), 'a'.repeat(64));
	expect(revoke).toHaveBeenCalledWith('to.bitkit', 'secret', expect.any(String), 'a'.repeat(64));
});

describe('knows all apps of a pubky, so that revoking one ends its access on every device', () => {
	const own = '0a'.repeat(16);
	const unnamed = 'dispatch-app:1ui67gx683i4nh5hmgbywkrkgc';
	const identity = (signer: string): void => {
		const base64Url = (value: Buffer | string): string => Buffer.from(value as string).toString('base64url');
		const body = base64Url(JSON.stringify({ signer: base64Url(Buffer.from(signer, 'hex')), apps: [] }));
		jest.mocked(get).mockResolvedValue(ok(JSON.stringify({ body, sig: 'x' })));
	};
	/** What this install has in the Keychain: the key of its records, and the signer ID it kept. */
	const kept = (storeKey?: string, id?: string): void => {
		readEntry.mockImplementation(async ({ key }: { key: string }) => {
			const value = key === 'dispatch-install-id:abc' ? id : storeKey;
			return value ? { status: 'found', value } : { status: 'not_found' };
		});
	};
	const nativeLists = (...apps: string[]): void => {
		jest.mocked(dispatchEnrolledApps).mockResolvedValue(ok(apps));
		enrolled.mockResolvedValue(ok(apps.includes(unnamed)));
	};
	beforeEach(() => {
		kept('a'.repeat(64), own);
		identity(own);
		nativeLists('shop.example', 'bitkit.to');
		jest.mocked(listBitkitApps).mockResolvedValue([]);
	});

	it('while it manages the pubky', async () => {
		expect(await knowsAllApps('pk:abc')).toBe(true);
		expect(get).toHaveBeenCalledWith('pubky://abc/pub/pubky-dispatch/v1/identity.json');
	});

	it.each<[string, () => unknown]>([
		['another one manages the pubky, which Ring has yet to notice', () => identity('cd'.repeat(16))],
		['another one manages the pubky, as Ring knows', () => (pubkyData = { dispatchNotice: 'other' })],
		['Ring has yet to find out who does', () => (pubkyData = { dispatchNotice: 'retry' })],
		['a run finds that out meanwhile', () => jest.mocked(dispatchEnrolledApps).mockImplementation(async () => {
			pubkyData = { dispatchNotice: 'other' };
			return ok(['shop.example']);
		})],
		['this Ring never approved anything', () => kept()],
		['this Ring never signed for the pubky', () => kept('a'.repeat(64))],
		['the record cannot be read', () => jest.mocked(get).mockResolvedValue(err('offline'))],
		['the apps cannot be read', () => jest.mocked(dispatchEnrolledApps).mockResolvedValue(err('busy'))],
		['a restore is unfinished', () => enrolled.mockResolvedValue(ok(true))],
		['that cannot be read', () => enrolled.mockResolvedValue(err('busy'))],
		// For example the Bitkit of another phone that managed the pubky before.
		['it knows one only by its App ID', () => nativeLists('shop.example', unnamed)],
	])('but not while %s', async (_, change) => {
		change();
		expect(await knowsAllApps('pk:abc')).toBe(false);
	});

	it('when the Bitkit on this phone tells the client ID of the one it knew only by its App ID', async () => {
		nativeLists('shop.example', unnamed);
		jest.mocked(listBitkitApps).mockResolvedValue([
			{ appId: '94ebee99fe3e6ba1737c59820a288a33', clientId: 'bitkit.to' },
		]);
		jest.mocked(dispatchNameApp).mockImplementationOnce(async () => {
			nativeLists('shop.example', 'bitkit.to');
			return ok(true);
		});
		expect(await knowsAllApps('pk:abc')).toBe(true);
	});
});

describe('wipe', () => {
	const fs = jest.requireMock('@dr.pogodin/react-native-fs') as Record<string, jest.Mock>;

	// A file system that remembers what moves and goes: `paths` is what exists.
	const paths = new Set<string>();
	const live = (records: boolean, aside = false): void => {
		paths.clear();
		if (records) paths.add('store');
		if (aside) paths.add('store.wiped');
	};
	const key = (path: string): string => (path.endsWith('.wiped') ? 'store.wiped' : 'store');

	beforeEach(() => {
		readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
		fs.exists.mockImplementation(async (path: string) => paths.has(key(path)));
		fs.moveFile.mockImplementation(async (from: string, to: string) => {
			paths.delete(key(from));
			paths.add(key(to));
		});
		fs.unlink.mockImplementation(async (path: string) => {
			paths.delete(key(path));
		});
	});

	it('deletes the records when a partial wipe took their key', async () => {
		live(true);
		const res = await wipeDispatchStore(async () => {
			readEntry.mockResolvedValue({ status: 'not_found' });
			return err('one key failed');
		});
		expect(!res.isOk() && wipeStage(res.error)).toBe('keys');
		expect(fs.moveFile).toHaveBeenCalledTimes(1);
		expect(fs.unlink).toHaveBeenCalledWith(expect.stringMatching(/signer\.wiped$/));
	});

	it('waits for a running approval before it touches the records', async () => {
		live(true);
		const { promise, resolve } = Promise.withResolvers<ReturnType<typeof ok<undefined>>>();
		approve.mockReturnValueOnce(promise);
		const approval = approveDispatchEnrollment('pubkyauth://x', 'pk', 's', { dir: '/d', key: 'k' }, {} as DispatchEnrollmentReview);
		const wipeKeys = jest.fn(async () => ok(true));
		const waiting = jest.fn();
		const wipe = wipeDispatchStore(wipeKeys, waiting);
		await new Promise(setImmediate);
		expect(waiting).toHaveBeenCalledTimes(1);
		expect(fs.moveFile).not.toHaveBeenCalled();
		expect(wipeKeys).not.toHaveBeenCalled();
		resolve(ok(undefined));
		expect((await approval).isOk()).toBe(true);
		expect((await wipe).isOk()).toBe(true);
		expect(paths.size).toBe(0);
	});

	it.each([
		['the keys are wiped', async () => ok(true)],
		['the keys could not be wiped', async () => err<boolean>('locked')],
	])('starts no approval with records opened before it, also after %s', async (_, wipeKeys) => {
		live(true);
		installId.mockResolvedValue(ok('0a'));
		approve.mockResolvedValue(ok('done'));
		const approveWith = (opened: Awaited<ReturnType<typeof openDispatchStore>>): Promise<Result<string>> =>
			opened.isErr()
				? Promise.resolve(err(opened.error))
				: approveDispatchEnrollment('pubkyauth://x', 'pk', 'secret', opened.value, {} as DispatchEnrollmentReview);
		const opened = await openDispatchStore('pk', 'secret');
		const wiped = await wipeDispatchStore(async () => {
			// Native would make new records, which nothing can read once their key is gone.
			expect((await approveWith(opened)).isErr()).toBe(true);
			return wipeKeys();
		});
		if (wiped.isOk()) readEntry.mockResolvedValue({ status: 'found', value: 'b'.repeat(64) });
		expect((await approveWith(opened)).isErr()).toBe(true);
		expect(approve).not.toHaveBeenCalled();
		// Opened again, they are the ones from before, or new ones.
		expect((await approveWith(await openDispatchStore('pk', 'secret'))).isOk()).toBe(true);
		expect(approve).toHaveBeenCalledTimes(1);
	});

	it('waits for a revocation that waits for a run, too', async () => {
		live(true);
		const steps: string[] = [];
		const run = Promise.withResolvers<Awaited<ReturnType<typeof dispatchResume>>>();
		resume.mockReturnValueOnce(run.promise);
		revoke.mockResolvedValueOnce(err(new Error('dispatch-pending/retry: signer: the store is in use')));
		enrolled.mockResolvedValue(ok(false));
		resume.mockImplementationOnce(async () => {
			await new Promise(setImmediate);
			steps.push('revoked');
			return ran();
		});
		const resumed = resumeDispatch('pk', 'secret');
		await new Promise(setImmediate);
		const revoked = revokeDispatchApp('to.bitkit', 'pk', 'secret');
		await new Promise(setImmediate);
		const wipe = wipeDispatchStore(async () => {
			steps.push('keys wiped');
			return ok(true);
		});
		await new Promise(setImmediate);
		run.resolve(ran());
		expect((await revoked).isOk()).toBe(true);
		await Promise.all([resumed, wipe]);
		expect(steps).toEqual(['revoked', 'keys wiped']);
	});

	it('deletes the records once the keys are wiped', async () => {
		live(true);
		const res = await wipeDispatchStore(async () => ok(true));
		expect(res.isOk()).toBe(true);
		expect(fs.moveFile).toHaveBeenCalledWith(expect.stringMatching(/signer$/), expect.stringMatching(/signer\.wiped$/));
		expect(fs.unlink).toHaveBeenCalledWith(expect.stringMatching(/signer\.wiped$/));
	});

	it('puts the records back when the keys could not be wiped', async () => {
		live(true);
		const res = await wipeDispatchStore(async () => err('locked'));
		expect(!res.isOk() && wipeStage(res.error)).toBe('keys');
		expect(fs.moveFile).toHaveBeenLastCalledWith(expect.stringMatching(/signer\.wiped$/), expect.stringMatching(/signer$/));
		expect(fs.unlink).not.toHaveBeenCalled();
	});

	it('puts the records back when wiping the keys throws', async () => {
		live(true);
		const res = await wipeDispatchStore(async () => {
			throw new Error('keychain gone');
		});
		expect(!res.isOk() && wipeStage(res.error)).toBe('keys');
		expect(fs.moveFile).toHaveBeenLastCalledWith(expect.stringMatching(/signer\.wiped$/), expect.stringMatching(/signer$/));
	});

	it('puts records left aside back while their key is saved, and deletes them once it is gone', async () => {
		live(false, true);
		readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
		expect((await openDispatchStore('pk', 'secret')).isOk()).toBe(true);
		expect(fs.moveFile).toHaveBeenCalledWith(expect.stringMatching(/signer\.wiped$/), expect.stringMatching(/signer$/));
		expect(fs.unlink).not.toHaveBeenCalled();

		fs.moveFile.mockClear();
		live(false, true);
		readEntry.mockResolvedValue({ status: 'not_found' });
		await isDispatchAppEnrolled('to.bitkit', 'pk:abc');
		expect(fs.unlink).toHaveBeenCalledWith(expect.stringMatching(/signer\.wiped$/));
		expect(fs.moveFile).not.toHaveBeenCalled();
	});

	it('settles what an earlier wipe left aside before setting the records aside', async () => {
		// Both there with the key saved: the live records stay, the stale copy goes.
		live(true, true);
		readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
		const res = await wipeDispatchStore(async () => ok(true));
		expect(res.isOk()).toBe(true);
		expect(fs.unlink.mock.calls[0][0]).toMatch(/signer\.wiped$/);
		expect(fs.moveFile).toHaveBeenCalledWith(expect.stringMatching(/signer$/), expect.stringMatching(/signer\.wiped$/));
	});

	it('keeps records whose key was already missing when the wipe fails', async () => {
		live(true);
		readEntry.mockResolvedValue({ status: 'not_found' });
		const res = await wipeDispatchStore(async () => err('unpublish failed'));
		expect(!res.isOk() && wipeStage(res.error)).toBe('keys');
		expect(paths.has('store')).toBe(true);
		expect(fs.moveFile).not.toHaveBeenCalled();
		expect(fs.unlink).not.toHaveBeenCalled();
	});

	it('deletes records already without their key once the keys are wiped', async () => {
		live(true);
		readEntry.mockResolvedValue({ status: 'not_found' });
		fs.unlink.mockRejectedValueOnce(new Error('busy'));
		const res = await wipeDispatchStore(async () => ok(true));
		expect(!res.isOk() && wipeStage(res.error)).toBe('cleanup');
		// The delete failed: they wait aside, and the next load deletes them.
		expect([...paths]).toEqual(['store.wiped']);
		await isDispatchAppEnrolled('to.bitkit', 'pk:abc');
		expect(paths.size).toBe(0);
	});

	it('fails while records without their key stay in place, and can be tried again', async () => {
		live(true);
		readEntry.mockResolvedValue({ status: 'not_found' });
		fs.moveFile.mockRejectedValueOnce(new Error('busy'));
		fs.unlink.mockRejectedValueOnce(new Error('busy'));
		const res = await wipeDispatchStore(async () => ok(true));
		expect(!res.isOk() && wipeStage(res.error)).toBe('cleanup');
		expect((await wipeDispatchStore(async () => ok(true))).isOk()).toBe(true);
		expect(paths.size).toBe(0);
	});

	it('fails when nobody can tell whether such records are still there', async () => {
		live(true);
		readEntry.mockResolvedValue({ status: 'not_found' });
		fs.moveFile.mockRejectedValueOnce(new Error('busy'));
		fs.unlink.mockImplementationOnce(async () => {
			fs.exists.mockRejectedValueOnce(new Error('busy'));
			throw new Error('busy');
		});
		const res = await wipeDispatchStore(async () => ok(true));
		expect(!res.isOk() && wipeStage(res.error)).toBe('cleanup');
	});

	it('says when the records could not be deleted, and deletes them when it is tried again', async () => {
		live(true);
		const wipeKeys = async (): Promise<ReturnType<typeof ok<boolean>>> => {
			readEntry.mockResolvedValue({ status: 'not_found' });
			return ok(true);
		};
		fs.unlink.mockRejectedValueOnce(new Error('busy'));
		const res = await wipeDispatchStore(wipeKeys);
		expect(!res.isOk() && wipeStage(res.error)).toBe('cleanup');
		expect([...paths]).toEqual(['store.wiped']);
		expect((await wipeDispatchStore(wipeKeys)).isOk()).toBe(true);
		expect(paths.size).toBe(0);
	});

	it('leaves the records aside when the keychain can not be read after a failed wipe', async () => {
		live(true);
		const res = await wipeDispatchStore(async () => {
			readEntry.mockResolvedValue({ status: 'error' });
			return err('locked');
		});
		expect(!res.isOk() && wipeStage(res.error)).toBe('keys');
		expect([...paths]).toEqual(['store.wiped']);
	});

	it('lets store work wait for a wipe in flight', async () => {
		live(true);
		installId.mockResolvedValue(ok('cd'));
		let finish: (value: unknown) => void = () => undefined;
		const wipe = wipeDispatchStore(
			() => new Promise(resolve => {
				finish = resolve;
			}) as never,
		);
		const opened = openDispatchStore('pk', 'secret');
		await new Promise(resolve => setImmediate(resolve));
		// The records are aside while the keys go: a load now would find none.
		expect(readEntry).toHaveBeenCalledTimes(1);
		readEntry.mockResolvedValue({ status: 'not_found' });
		finish(ok(true));
		await wipe;
		await opened;
		expect(readEntry).toHaveBeenCalledTimes(2);
		expect(paths.has('store.wiped')).toBe(false);
	});

	it('wipes no keys when the records could not be set aside', async () => {
		live(true);
		fs.moveFile.mockRejectedValueOnce(new Error('busy'));
		const keys = jest.fn(async () => ok(true));
		const res = await wipeDispatchStore(keys);
		expect(!res.isOk() && wipeStage(res.error)).toBe('records');
		expect(keys).not.toHaveBeenCalled();
	});
});

describe('a pubky made in Bitkit, whose key Ring only reads from there', () => {
	const store = { dir: '/d', key: 'k' };
	const made: ISetPubkyData = { sourceApp: 'to.bitkit', dispatchNotice: 'takeover-failed' };
	const calls: [string, () => Promise<Result<unknown>>][] = [
		['a sign-in', () => restoreDispatch('pk:made', 'secret')],
		['a take-over', () => restoreDispatch('pk:made', 'secret', 'takeOver')],
		['the start of a lost account', () => restoreDispatch('pk:made', 'secret', 'start')],
		['a run', () => resumeDispatch('pk:made', 'secret')],
		['opening the store for an approval', () => openDispatchStore('pk:made', 'secret')],
		[
			'an approval',
			() => approveDispatchEnrollment('pubkyauth://x', 'pk:made', 'secret', store, {} as DispatchEnrollmentReview),
		],
		['a revocation', () => revokeDispatchApp('shop.example', 'pk:made', 'secret')],
	];
	const signs = [approve, resume, restore, revoke, takeOverSigning];
	beforeEach(() => {
		signs.forEach(call => call.mockReset());
		readEntry.mockReset().mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
		jest.mocked(RNFS.exists).mockResolvedValue(true);
	});

	it.each(calls)('is never signed for by %s', async (_, call) => {
		pubkyData = made;
		await call();
		signs.forEach(signing => expect(signing).not.toHaveBeenCalled());
		expect(pubkyData).toEqual(made);
	});

	// A revocation doesn't wait, and a run takes the result of the one before.
	const waits = calls.filter(([name]) => !['a revocation', 'a run'].includes(name));
	it.each(waits)('nor by %s that waited while it became one', async (_, call) => {
		const before = Promise.withResolvers<Result<DispatchResumed>>();
		resume.mockReturnValueOnce(before.promise);
		const running = resumeDispatch('pk:made', 'secret');
		await new Promise(resolve => setImmediate(resolve));
		const waiting = call();
		await new Promise(resolve => setImmediate(resolve));
		pubkyData = { sourceApp: 'to.bitkit' };
		before.resolve(ran());
		await Promise.all([running, waiting]);
		signs.forEach(signing => expect(signing).toHaveBeenCalledTimes(signing === resume ? 1 : 0));
	});
});
