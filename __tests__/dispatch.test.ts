import * as RNFS from '@dr.pogodin/react-native-fs';
import {
	dispatchAppEnrolled,
	dispatchApproveRequest,
	dispatchResume,
	dispatchReviewRequest,
	dispatchRevokeApp,
	generateSecretKey,
} from '@synonymdev/react-native-pubky';
import { err, ok } from '@synonymdev/result';
import { readKeychainEntry, setKeychainValue } from '../src/utils/keychain';
import {
	approveDispatchEnrollment,
	dispatchErrorMessage,
	isDispatchAppEnrolled,
	openDispatchStore,
	resumeDispatch,
	reviewDispatchEnrollment,
	revokeDispatchApp,
	type DispatchEnrollmentReview,
} from '../src/utils/dispatch';

jest.mock('@dr.pogodin/react-native-fs', () => ({
	__esModule: true,
	DocumentDirectoryPath: '/docs',
	LibraryDirectoryPath: '/library',
	exists: jest.fn(async () => true),
	unlink: jest.fn(async () => undefined),
}));
jest.mock('@synonymdev/react-native-pubky', () => ({
	dispatchAppEnrolled: jest.fn(),
	dispatchApproveRequest: jest.fn(),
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
jest.mock('../src/i18n', () => ({
	__esModule: true,
	default: { t: (key: string) => key },
}));

const readEntry = readKeychainEntry as jest.Mock;
const setValue = setKeychainValue as jest.Mock;
const review = dispatchReviewRequest as jest.Mock;
const random = generateSecretKey as jest.Mock;
const approve = dispatchApproveRequest as jest.Mock;
const resume = dispatchResume as jest.Mock;
const enrolled = dispatchAppEnrolled as jest.Mock;
const revoke = dispatchRevokeApp as jest.Mock;

beforeEach(() => {
	jest.clearAllMocks();
	jest.mocked(RNFS.exists).mockResolvedValue(false);
	review.mockResolvedValue(ok({ enrolled: true }));
	setValue.mockImplementation(async ({ value }: { value: string }) => ok(value));
	random.mockResolvedValue(ok({ secret_key: 'b'.repeat(64), public_key: 'pk', uri: 'pubky://pk' }));
});

it('opens the store with the saved key', async () => {
	readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });

	await reviewDispatchEnrollment('pubkyauth://x', 'pk');

	expect(review).toHaveBeenCalledWith('pubkyauth://x', 'pk', expect.stringMatching(/dispatch-signer$/), 'a'.repeat(64));
	expect(RNFS.unlink).not.toHaveBeenCalled();
	expect(setValue).not.toHaveBeenCalled();
});

it('reviews without a key, and makes none, on a device that never approved', async () => {
	readEntry.mockResolvedValue({ status: 'not_found' });
	jest.mocked(RNFS.exists).mockResolvedValue(false);

	await reviewDispatchEnrollment('pubkyauth://x', 'pk');

	expect(review).toHaveBeenCalledWith('pubkyauth://x', 'pk', expect.stringMatching(/dispatch-signer$/), '');
	expect(random).not.toHaveBeenCalled();
	expect(setValue).not.toHaveBeenCalled();
	expect(RNFS.unlink).not.toHaveBeenCalled();
});

it('never reads records whose key is missing as none', async () => {
	readEntry.mockResolvedValue({ status: 'not_found' });
	jest.mocked(RNFS.exists).mockResolvedValue(true);

	const reviewed = await reviewDispatchEnrollment('pubkyauth://x', 'pk');
	const enrolledApp = await isDispatchAppEnrolled('app', 'pk');

	expect(!reviewed.isOk() && reviewed.error.message).toBe('auth.dispatchStoreKeyMissing');
	expect(!enrolledApp.isOk() && enrolledApp.error.message).toBe('auth.dispatchStoreKeyMissing');
	expect(review).not.toHaveBeenCalled();
	expect(RNFS.unlink).not.toHaveBeenCalled();
});

it('keeps records whose key is missing instead of starting afresh', async () => {
	readEntry.mockResolvedValue({ status: 'not_found' });
	jest.mocked(RNFS.exists).mockResolvedValue(true);

	const store = await openDispatchStore();

	expect(!store.isOk() && store.error.message).toBe('auth.dispatchStoreKeyMissing');
	expect(RNFS.unlink).not.toHaveBeenCalled();
	expect(random).not.toHaveBeenCalled();
	expect(setValue).not.toHaveBeenCalled();
});

it('starts a fresh store at the first approval when no key is saved', async () => {
	readEntry.mockResolvedValue({ status: 'not_found' });
	jest.mocked(RNFS.exists).mockResolvedValue(false);

	const store = await openDispatchStore();

	expect(RNFS.unlink).not.toHaveBeenCalled();
	expect(setValue).toHaveBeenCalledWith({ key: 'dispatch-signer-store-key', value: 'b'.repeat(64) });
	expect(store.isOk() && store.value.key).toBe('b'.repeat(64));
});

it('keeps the store when the keychain read fails', async () => {
	readEntry.mockResolvedValue({ status: 'error', locked: true, error: new Error('locked') });

	const res = await reviewDispatchEnrollment('pubkyauth://x', 'pk');

	expect(res.isErr()).toBe(true);
	expect(RNFS.unlink).not.toHaveBeenCalled();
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
	const approved = await approveDispatchEnrollment('pubkyauth://x', 'secret', store.isOk() ? store.value : never(), shown);

	expect(review).toHaveBeenCalledWith('pubkyauth://x', 'abc', expect.any(String), 'a'.repeat(64));
	expect(approve).toHaveBeenCalledWith('pubkyauth://x', 'secret', expect.any(String), 'a'.repeat(64), shown);
	expect(approved.isOk()).toBe(true);
});

it('resumes kept approvals with the saved store', async () => {
	readEntry.mockResolvedValue({ status: 'found', value: 'a'.repeat(64) });
	resume.mockResolvedValue(ok(2));

	const res = await resumeDispatch('secret');

	expect(res.isOk() && res.value).toBe(2);
	expect(resume).toHaveBeenCalledWith('secret', expect.any(String), 'a'.repeat(64));
	expect(setValue).not.toHaveBeenCalled();
});

it('resumes nothing and makes no key on a device that never enrolled', async () => {
	readEntry.mockResolvedValue({ status: 'not_found' });

	const res = await resumeDispatch('secret');

	expect(res.isOk() && res.value).toBe(0);
	expect(random).not.toHaveBeenCalled();
	expect(setValue).not.toHaveBeenCalled();
	expect(resume).not.toHaveBeenCalled();
});


const never = (): never => {
	throw new Error('no store');
};

it('explains known refusals in the user language and passes others through', () => {
	expect(dispatchErrorMessage(new Error('dispatch-refused/no-dispatch: the request names no Dispatch'))).toBe(
		'auth.dispatchRefused.no-dispatch',
	);
	expect(dispatchErrorMessage(new Error('dispatch-pending/clock: clock off'))).toBe('auth.dispatchPending.clock');
	expect(dispatchErrorMessage(new Error('relay unreachable'))).toBe('relay unreachable');
});

it('reports a refused approval in the user language', async () => {
	approve.mockResolvedValue(err(new Error('dispatch-refused/other-pubky: another pubky')));

	const res = await approveDispatchEnrollment('pubkyauth://x', 'secret', { dir: '/d', key: 'k' }, {} as DispatchEnrollmentReview);

	expect(!res.isOk() && res.error.message).toBe('auth.dispatchRefused.other-pubky');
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
