import { err, ok } from '@synonymdev/result';
import { requireDeviceAuthentication } from '../src/utils/deviceAuth';
import { isDispatchAppEnrolled, revokeDispatchApp } from '../src/utils/dispatch.ts';
import { getPubkyDataFromStore } from '../src/utils/store-helpers.ts';
import { revokeDispatchEnrollments } from '../src/utils/pubky.ts';

jest.mock('../src/utils/dispatch.ts', () => ({
	approveDispatchEnrollment: jest.fn(),
	isDispatchAppEnrolled: jest.fn(),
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

	expect(res.isOk() && res.value).toBe(0);
	expect(deviceAuth).not.toHaveBeenCalled();
	expect(revoke).not.toHaveBeenCalled();
});

it('asks for device authentication once and revokes each app it was given', async () => {
	const res = await revokeDispatchEnrollments({
		pubky: 'user',
		clientIds: ['suite', 'chat', 'suite'],
		isCurrent: () => true,
	});

	expect(res.isOk() && res.value).toBe(2);
	expect(deviceAuth).toHaveBeenCalledTimes(1);
	expect(revoke.mock.calls).toEqual([
		['suite', 'identity-secret'],
		['chat', 'identity-secret'],
	]);
	// The caller found these enrolled and showed the user: nothing is looked up again here.
	expect(enrolled).not.toHaveBeenCalled();
});

it('stops when the grant list changes or a revoke fails', async () => {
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

	revoke.mockResolvedValueOnce(err(new Error('dispatch-pending/retry: offline')));
	const failed = await revokeDispatchEnrollments({ pubky: 'user', clientIds: ['suite'], isCurrent: () => true });
	// Not the enrollment's "Ring will finish it" text: the revoke failed and the access stays.
	expect(!failed.isOk() && failed.error.message).toBe('grants.revokePaykitFailed');
});

it('revokes nothing when device authentication is cancelled', async () => {
	deviceAuth.mockRejectedValueOnce(new Error('cancelled'));

	const res = await revokeDispatchEnrollments({ pubky: 'user', clientIds: ['suite'], isCurrent: () => true });

	expect(res.isErr()).toBe(true);
	expect(revoke).not.toHaveBeenCalled();
});
