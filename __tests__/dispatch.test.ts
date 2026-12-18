import * as RNFS from '@dr.pogodin/react-native-fs';
import { dispatchReviewRequest, generateSecretKey } from '@synonymdev/react-native-pubky';
import { ok } from '@synonymdev/result';
import { readKeychainEntry, setKeychainValue } from '../src/utils/keychain';
import { reviewDispatchEnrollment } from '../src/utils/dispatch';

jest.mock('@dr.pogodin/react-native-fs', () => ({
	__esModule: true,
	DocumentDirectoryPath: '/docs',
	LibraryDirectoryPath: '/library',
	exists: jest.fn(async () => true),
	unlink: jest.fn(async () => undefined),
}));
jest.mock('@synonymdev/react-native-pubky', () => ({
	dispatchApproveRequest: jest.fn(),
	dispatchResume: jest.fn(),
	dispatchReviewRequest: jest.fn(),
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

beforeEach(() => {
	jest.clearAllMocks();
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

it('starts a fresh store only when no key is saved', async () => {
	readEntry.mockResolvedValue({ status: 'not_found' });

	await reviewDispatchEnrollment('pubkyauth://x', 'pk');

	expect(RNFS.unlink).toHaveBeenCalledWith(expect.stringMatching(/dispatch-signer$/));
	expect(setValue).toHaveBeenCalledWith({ key: 'dispatch-signer-store-key', value: 'b'.repeat(64) });
	expect(review).toHaveBeenCalledWith('pubkyauth://x', 'pk', expect.any(String), 'b'.repeat(64));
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
	readEntry.mockResolvedValue({ status: 'not_found' });

	await Promise.all([reviewDispatchEnrollment('pubkyauth://x', 'pk'), reviewDispatchEnrollment('pubkyauth://y', 'pk')]);

	expect(random).toHaveBeenCalledTimes(1);
});
