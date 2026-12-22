import * as RNFS from '@dr.pogodin/react-native-fs';
import {
	dispatchAppEnrolled,
	dispatchApproveRequest,
	dispatchEnrolledApps,
	dispatchInstallId,
	dispatchResume,
	dispatchReviewRequest,
	dispatchRevokeApp,
	generateSecretKey,
} from '@synonymdev/react-native-pubky';
import { err, ok } from '@synonymdev/result';
import { readKeychainEntry, setKeychainValue } from '../src/utils/keychain';
import {
	approveDispatchEnrollment,
	enrolledDispatchApps,
	isDispatchAppEnrolled,
	openDispatchStore,
	resumeDispatch,
	reviewDispatchEnrollment,
	revokeDispatchApp,
	wipeDispatchStore,
	wipeStage,
	type DispatchEnrollmentReview,
} from '../src/utils/dispatch';

jest.mock('@dr.pogodin/react-native-fs', () => ({
	__esModule: true,
	DocumentDirectoryPath: '/docs',
	LibraryDirectoryPath: '/library',
	exists: jest.fn(async () => true),
	moveFile: jest.fn(async () => undefined),
	unlink: jest.fn(async () => undefined),
}));
jest.mock('@synonymdev/react-native-pubky', () => ({
	dispatchAppEnrolled: jest.fn(),
	dispatchApproveRequest: jest.fn(),
	dispatchEnrolledApps: jest.fn(),
	dispatchInstallId: jest.fn(),
	dispatchLabelHolder: (error: Error) => /label-taken: (.+)$/.exec(error.message)?.[1],
	dispatchPending: (error: Error) => /dispatch-pending\/([a-z-]+):/.exec(error.message)?.[1],
	dispatchRefusal: (error: Error) => /dispatch-refused\/([a-z-]+):/.exec(error.message)?.[1],
	dispatchResume: jest.fn(),
	dispatchReviewRequest: jest.fn(),
	dispatchRevokeApp: jest.fn(),
	generateSecretKey: jest.fn(),
	isDispatchEnrollmentUrl: jest.fn(),
}));
jest.mock('../src/utils/keychain', () => ({
	readKeychainEntry: jest.fn(),
	setKeychainValue: jest.fn(),
}));
jest.mock('../src/utils/store-helpers', () => ({ getPubkyDataFromStore: jest.fn() }));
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
const enrolled = dispatchAppEnrolled as jest.Mock;
const revoke = dispatchRevokeApp as jest.Mock;

beforeEach(() => {
	jest.clearAllMocks();
	jest.mocked(RNFS.exists).mockResolvedValue(false);
	review.mockResolvedValue(ok({ enrolled: true }));
	installId.mockResolvedValue(ok(undefined));
	setValue.mockImplementation(async ({ value }: { value: string }) => ok(value));
	random.mockResolvedValue(ok({ secret_key: 'b'.repeat(64), public_key: 'pk', uri: 'pubky://pk' }));
});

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

	const store = await openDispatchStore();

	expect(!store.isOk() && store.error.message).toBe('auth.dispatchRefused.any');
	// Only records a wipe set aside may go, never these.
	expect(RNFS.unlink).not.toHaveBeenCalledWith(expect.stringMatching(/signer$/));
	expect(random).not.toHaveBeenCalled();
	expect(setValue).not.toHaveBeenCalled();
});

it('starts a fresh store at the first approval when no key is saved', async () => {
	readEntry.mockResolvedValue({ status: 'not_found' });
	jest.mocked(RNFS.exists).mockResolvedValue(false);

	const store = await openDispatchStore();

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

	const [first, second] = await Promise.all([openDispatchStore(), openDispatchStore()]);

	expect(random).toHaveBeenCalledTimes(1);
	expect(first.isOk() && second.isOk() && second.value.key).toBe('b'.repeat(64));
});

it('reviews with the pubky in z-base-32 and approves with the saved key', async () => {
	readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
	approve.mockResolvedValue(ok(undefined));

	await reviewDispatchEnrollment('pubkyauth://x', 'pk:abc');
	const store = await openDispatchStore();
	const shown = { renews: false, dispatchOrigin: 'https://dispatch.example' } as DispatchEnrollmentReview;
	const approved = await approveDispatchEnrollment('pubkyauth://x', 'pk', 'secret', store.isOk() ? store.value : never(), shown);

	expect(review).toHaveBeenCalledWith('pubkyauth://x', 'abc', expect.any(String), 'a'.repeat(64));
	expect(approve).toHaveBeenCalledWith('pubkyauth://x', 'secret', expect.any(String), 'a'.repeat(64), shown);
	expect(approved.isOk()).toBe(true);
});

it('resumes kept approvals with the saved store', async () => {
	readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
	resume.mockResolvedValue(ok(2));

	const res = await resumeDispatch('pk', 'secret');

	expect(res.isOk() && res.value).toBe(2);
	expect(resume).toHaveBeenCalledWith('secret', expect.any(String), 'a'.repeat(64));
	expect(setValue).not.toHaveBeenCalled();
});

it('resumes nothing and makes no key on a device that never enrolled', async () => {
	readEntry.mockResolvedValue({ status: 'not_found' });

	const res = await resumeDispatch('pk', 'secret');

	expect(res.isOk() && res.value).toBe(0);
	expect(random).not.toHaveBeenCalled();
	expect(setValue).not.toHaveBeenCalled();
	expect(resume).not.toHaveBeenCalled();
});


const never = (): never => {
	throw new Error('no store');
};

it.each([
	{ native: 'dispatch-refused/other-pubky: x', text: 'auth.dispatchRefused.other-pubky' },
	{ native: 'dispatch-refused/first-account-present: x', text: 'auth.dispatchRefused.first-account-present' },
	{ native: 'dispatch-refused/other-signer: x', text: 'auth.dispatchRefused.other-signer' },
	// Names the connected shop, for the user only.
	{
		native: 'dispatch-refused/label-taken: shop\u202e.example',
		text: `auth.dispatchRefused.label-taken ${JSON.stringify({ app: 'shop\\u{202E}.example' })}`,
	},
	{ native: 'dispatch-refused/label-taken: ', text: 'auth.dispatchRefused.label-taken-unknown' },
	// Nothing the user can do about these: one text. The code still tells the app which it was.
	{ native: 'dispatch-refused/signature: x', text: 'auth.dispatchRefused.any' },
	{ native: 'dispatch-refused/first-enrollment-held: x', text: 'auth.dispatchRefused.any' },
	{ native: 'dispatch-pending/clock: x', text: 'auth.dispatchPending.clock' },
	{ native: 'dispatch-pending/unconfirmed: x', text: 'auth.dispatchPending.unconfirmed' },
])('keeps the code of $native for the app and the text for the user', async ({ native, text }) => {
	approve.mockResolvedValue(err(new Error(native)));

	const res = await approveDispatchEnrollment('pubkyauth://x', 'pk', 'secret', { dir: '/d', key: 'k' }, {} as DispatchEnrollmentReview);

	expect(res.isErr() && res.error).toMatchObject({ code: native.split(':')[0], message: text });
});

it('lists the enrolled apps with the saved key, and none without one', async () => {
	const list = jest.mocked(dispatchEnrolledApps).mockResolvedValue(ok(['shop.example']));
	readEntry.mockResolvedValue({ status: 'not_found' });
	const none = await enrolledDispatchApps('pk:abc');
	expect(none.isOk() && none.value).toEqual([]);
	expect(list).not.toHaveBeenCalled();

	readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
	const apps = await enrolledDispatchApps('pk:abc');
	expect(apps.isOk() && apps.value).toEqual(['shop.example']);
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

	it('is kept at a resume when it could not be saved before, and written once', async () => {
		resume.mockResolvedValue(ok(1));
		setValue.mockResolvedValueOnce(err('locked'));
		for (let round = 0; round < 3; round++) {
			const resumed = await resumeDispatch('pk:abc', 'secret');
			expect(resumed.isOk() && resumed.value).toBe(1);
		}
		expect(setValue.mock.calls).toEqual([[saved], [saved]]);
	});

	it('never changes how the call went', async () => {
		resume.mockResolvedValue(ok(1));
		installId.mockRejectedValue(new Error('no such call'));
		const resumed = await resumeDispatch('pk:abc', 'secret');
		expect(resumed.isOk() && resumed.value).toBe(1);
		expect(setValue).not.toHaveBeenCalled();
	});
});

it('keeps native details off the screen', async () => {
	readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
	review.mockResolvedValue(err(new Error('sqlite: unable to open /data/user/0/app.pubkyring/store')));

	const res = await reviewDispatchEnrollment('pubkyauth://x', 'pk');

	expect(res.isErr() && res.error.message).toBe('auth.dispatchRefused.any');
});

it('counts a revocation kept for the next resume as revoked, and a refused one as failed', async () => {
	readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
	revoke.mockResolvedValueOnce(err(new Error('dispatch-pending/retry: offline')));
	const kept = await revokeDispatchApp('to.bitkit', 'secret');
	expect(kept.isOk() && kept.value).toBe(true);
	revoke.mockResolvedValueOnce(err(new Error('dispatch-refused/request: no')));
	expect((await revokeDispatchApp('to.bitkit', 'secret')).isErr()).toBe(true);
});

it('finds and revokes an enrolled app with the saved key, and nothing without one', async () => {
	readEntry.mockResolvedValue({ status: 'not_found' });
	expect((await isDispatchAppEnrolled('to.bitkit', 'pk:abc')).isOk()).toBe(true);
	expect((await revokeDispatchApp('to.bitkit', 'secret')).isOk()).toBe(true);
	expect(enrolled).not.toHaveBeenCalled();
	expect(revoke).not.toHaveBeenCalled();

	readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
	enrolled.mockResolvedValue(ok(true));
	revoke.mockResolvedValue(ok(true));
	await isDispatchAppEnrolled('to.bitkit', 'pk:abc');
	await revokeDispatchApp('to.bitkit', 'secret');

	expect(enrolled).toHaveBeenCalledWith('to.bitkit', 'abc', expect.any(String), 'a'.repeat(64));
	expect(revoke).toHaveBeenCalledWith('to.bitkit', 'secret', expect.any(String), 'a'.repeat(64));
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
		expect((await openDispatchStore()).isOk()).toBe(true);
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
		expect(res.isOk()).toBe(true);
		// The delete failed: they wait aside, and the next load deletes them.
		expect([...paths]).toEqual(['store.wiped']);
		await isDispatchAppEnrolled('to.bitkit', 'pk:abc');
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
		let finish: (value: unknown) => void = () => undefined;
		const wipe = wipeDispatchStore(
			() => new Promise(resolve => {
				finish = resolve;
			}) as never,
		);
		const opened = openDispatchStore();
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
