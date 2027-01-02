import { err, ok } from '@synonymdev/result';
import { requireDeviceAuthentication } from '../src/utils/deviceAuth';
import { isDispatchAppEnrolled, revokeDispatchApp } from '../src/utils/dispatch.ts';
import { getPubkyDataFromStore } from '../src/utils/store-helpers.ts';
import { revokeDispatchEnrollments } from '../src/utils/pubky.ts';

jest.mock('../src/utils/dispatch.ts', () => ({
	approveDispatchEnrollment: jest.fn(),
	isDispatchAppEnrolled: jest.fn(),
	isRevocationKept: (error: Error) => error.message.startsWith('dispatch-'),
	isClockOff: (error: Error) => error.message.startsWith('dispatch-pending/clock'),
	isRingOutdated: (error: Error) => error.message.startsWith('dispatch-refused/update-required'),
	isSignedElsewhere: (error: Error) => error.message.startsWith('dispatch-refused/other-signer'),
	openDispatchStore: jest.fn(),
	resumeDispatch: jest.fn(),
	revokeDispatchApp: jest.fn(),
}));
jest.mock('../src/utils/deviceAuth', () => ({
	...jest.requireActual('../src/utils/deviceAuth'),
	requireDeviceAuthentication: jest.fn(async () => true),
}));
jest.mock('../src/utils/keychain.ts', () => ({
	getPubkySigningSecret: jest.fn(async () => {
		const { ok: resultOk } = require('@synonymdev/result');
		return resultOk('identity-secret');
	}),
}));
jest.mock('../src/utils/store-helpers.ts', () => ({ getPubkyDataFromStore: jest.fn() }));
jest.mock('../src/i18n', () => ({ __esModule: true, default: { t: (key: string) => key } }));
jest.mock('@synonymdev/react-native-toast', () => ({ showToast: jest.fn() }));
jest.mock('../src/store/slices/pubkysSlice.ts', () => ({}));
jest.mock('../src/utils/helpers.ts', () => ({ checkNetworkConnection: jest.fn(async () => true) }));
jest.mock('uuid', () => ({ __esModule: true, v5: jest.fn() }));

const enrolled = jest.mocked(isDispatchAppEnrolled);
const revoke = jest.mocked(revokeDispatchApp);
const deviceAuth = jest.mocked(requireDeviceAuthentication);

beforeEach(() => {
	jest.clearAllMocks();
	jest.mocked(getPubkyDataFromStore).mockReturnValue({} as never);
	enrolled.mockImplementation(async clientId => ok(clientId !== 'plain'));
	revoke.mockResolvedValue(ok(true));
});

it('unlocks nothing when no app is enrolled in Paykit', async () => {
	const res = await revokeDispatchEnrollments({ pubky: 'user', clientIds: [], isCurrent: () => true });

	expect(res.isOk() && res.value).toBe('done');
	expect(deviceAuth).not.toHaveBeenCalled();
	expect(revoke).not.toHaveBeenCalled();
});

it('asks for device authentication once and revokes each app it was given', async () => {
	const res = await revokeDispatchEnrollments({
		pubky: 'user',
		clientIds: ['suite', 'chat', 'suite'],
		isCurrent: () => true,
	});

	expect(res.isOk() && res.value).toBe('done');
	expect(deviceAuth).toHaveBeenCalledTimes(1);
	expect(revoke.mock.calls).toEqual([
		['suite', 'user', 'identity-secret'],
		['chat', 'user', 'identity-secret'],
	]);
	// The caller found these enrolled and showed the user: nothing is looked up again here.
	expect(enrolled).not.toHaveBeenCalled();
});

it('stops when the grant list changes', async () => {
	let current = true;
	revoke.mockImplementationOnce(async () => {
		current = false;
		return ok(true);
	});
	const changed = await revokeDispatchEnrollments({
		pubky: 'user',
		clientIds: ['suite', 'chat'],
		isCurrent: () => current,
	});
	expect(!changed.isOk() && changed.error.message).toBe('grants.listChanged');
	expect(revoke).toHaveBeenCalledTimes(1);
});

it.each([
	['dispatch-pending/retry: offline', 'later'],
	// Until the user corrects it, no try goes through.
	['dispatch-pending/clock: 2020', 'clock'],
	// Tried again here, it is refused again: another app or phone manages the pubky.
	['dispatch-refused/other-signer: x', 'elsewhere'],
	['dispatch-refused/update-required: x', 'outdated'],
])(
	'goes on with the other apps when the Dispatch has not taken one: %s',
	async (failure, state) => {
		revoke.mockResolvedValueOnce(err(new Error(failure)));
		const res = await revokeDispatchEnrollments({
			pubky: 'user',
			clientIds: ['own.dispatch', 'chat'],
			isCurrent: () => true,
		});
		expect(revoke.mock.calls.map(([clientId]) => clientId)).toEqual(['own.dispatch', 'chat']);
		expect(res.isOk() && res.value).toBe(state);
	},
);

it.each([
	['clock', 'later', 'clock'],
	['later', 'clock', 'clock'],
	['clock', 'outdated', 'outdated'],
	['later', 'outdated', 'outdated'],
	['outdated', 'later', 'outdated'],
	['elsewhere', 'outdated', 'elsewhere'],
	['outdated', 'elsewhere', 'elsewhere'],
])('says what the user has to do when one app is left for %s and one for %s: %s', async (first, second, state) => {
	const failures: Record<string, string> = {
		later: 'dispatch-pending/retry: offline',
		clock: 'dispatch-pending/clock: 2020',
		outdated: 'dispatch-refused/update-required: x',
		elsewhere: 'dispatch-refused/other-signer: x',
	};
	for (const left of [first, second]) revoke.mockResolvedValueOnce(err(new Error(failures[left])));
	const res = await revokeDispatchEnrollments({
		pubky: 'user',
		clientIds: ['suite', 'chat'],
		isCurrent: () => true,
	});
	expect(res.isOk() && res.value).toBe(state);
});

it('fails after the other apps when one revocation is not kept for later', async () => {
	revoke.mockResolvedValueOnce(err(new Error("the client's apps aren't known: offline")));
	const res = await revokeDispatchEnrollments({
		pubky: 'user',
		clientIds: ['suite', 'chat'],
		isCurrent: () => true,
	});
	expect(revoke).toHaveBeenCalledTimes(2);
	expect(!res.isOk() && res.error.message).toBe('grants.revokeTryAgain');
});

it('revokes nothing when device authentication is cancelled', async () => {
	deviceAuth.mockRejectedValueOnce(new Error('cancelled'));

	const res = await revokeDispatchEnrollments({ pubky: 'user', clientIds: ['suite'], isCurrent: () => true });

	expect(res.isErr()).toBe(true);
	expect(revoke).not.toHaveBeenCalled();
});
