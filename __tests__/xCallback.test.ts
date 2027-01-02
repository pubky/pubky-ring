import { Linking } from 'react-native';
import { holdWhileLeaving } from '../src/utils/dispatch';
import { openXCancel, openXError, openXSuccess } from '../src/utils/xCallback';

jest.mock('react-native', () => ({
	Linking: {
		openURL: jest.fn(),
	},
}));

jest.mock('../src/utils/dispatch', () => ({ holdWhileLeaving: jest.fn() }));

const openURLMock = Linking.openURL as jest.MockedFunction<typeof Linking.openURL>;

describe('xCallback', () => {
	beforeEach(() => {
		jest.clearAllMocks();
	});

	it('does not log callback URLs when openURL fails', async () => {
		const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
		openURLMock.mockRejectedValueOnce(new Error('unregistered scheme'));

		await openXSuccess({ xSuccess: 'bitkit://auth/return?token=not-a-real-secret' });

		expect(warnSpy).toHaveBeenCalledWith('Failed to open x-callback URL');
		expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining('not-a-real-secret'));
		warnSpy.mockRestore();
	});

	it('has what the runs say wait before each app it opens', async () => {
		const url = 'bitkit://auth/return';
		openURLMock.mockResolvedValue(undefined);
		await openXSuccess({ xSuccess: url });
		await openXError({ xError: url }, 'AUTH_ERROR', 'failed');
		await openXCancel({ xCancel: url });
		expect(openURLMock).toHaveBeenCalledTimes(3);
		expect(holdWhileLeaving).toHaveBeenCalledTimes(3);
		// Nothing to open.
		await openXSuccess({ xCancel: url });
		expect(holdWhileLeaving).toHaveBeenCalledTimes(3);
	});
});
