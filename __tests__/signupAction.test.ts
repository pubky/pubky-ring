import { InputAction } from '../src/utils/inputParser';
import { handleDirectSignupAction, handleSignupAction } from '../src/utils/actions/signupAction';
import { handleAuthAction } from '../src/utils/actions/authAction';
import { hideSheet } from '../src/sheets/sheetNavigation';
import { savePubky, signUpToHomeserver } from '../src/utils/pubky';
import { openXError } from '../src/utils/xCallback';
import { getSignedUpPubkysFromStore } from '../src/utils/store-helpers';
import { EBackupPreference } from '../src/types/pubky';
import { generateMnemonicPhraseAndKeypair } from '@synonymdev/react-native-pubky';
import { ok as resultOk } from '@synonymdev/result';

jest.mock('@synonymdev/react-native-pubky');

jest.mock('../src/i18n', () => ({
	__esModule: true,
	default: {
		t: (key: string) => key,
	},
}));

jest.mock('@synonymdev/react-native-toast', () => ({
	__esModule: true,
	showToast: jest.fn(),
}));

jest.mock('../src/utils/pubky', () => ({
	__esModule: true,
	savePubky: jest.fn(async () => {
		const { ok } = require('@synonymdev/result');
		return ok('pubky-created');
	}),
	signUpToHomeserver: jest.fn(async () => {
		const { ok } = require('@synonymdev/result');
		return ok({ grant_secret: 'grant-secret' });
	}),
}));

jest.mock('../src/utils/helpers', () => ({
	__esModule: true,
	checkNetworkConnection: jest.fn(async () => true),
}));

jest.mock('../src/utils/xCallback', () => ({
	__esModule: true,
	openXError: jest.fn(),
}));

jest.mock('../src/store/slices/pubkysSlice', () => ({
	__esModule: true,
	addProcessing: jest.fn((payload: { pubky: string }) => ({ type: 'pubky/addProcessing', payload })),
	removeProcessing: jest.fn((payload: { pubky: string }) => ({ type: 'pubky/removeProcessing', payload })),
}));

jest.mock('../src/store/slices/uiSlice', () => ({
	__esModule: true,
	setLoadingModalError: jest.fn((payload: unknown) => ({ type: 'ui/setLoadingModalError', payload })),
}));

jest.mock('../src/utils/signupErrors', () => ({
	__esModule: true,
	getSignupTokenErrorModalFields: jest.fn(() => ({})),
}));

jest.mock('../src/utils/store-helpers', () => ({
	__esModule: true,
	getPubkyDataFromStore: jest.fn(),
	getPubkyKeyBySignupTokenFromStore: jest.fn(() => undefined),
	getSignedUpPubkysFromStore: jest.fn(() => ({})),
}));

jest.mock('../src/utils/actions/authAction', () => ({
	__esModule: true,
	handleAuthAction: jest.fn(async () => {
		const { ok } = require('@synonymdev/result');
		return ok('authorized');
	}),
}));

jest.mock('../src/utils/dispatch', () => ({
	__esModule: true,
	isReservedClientId: (clientId: string) => clientId === 'reserved',
}));

jest.mock('../src/sheets/sheetNavigation', () => ({
	__esModule: true,
	hideSheet: jest.fn(),
}));

const handleAuthActionMock = handleAuthAction as jest.MockedFunction<typeof handleAuthAction>;
const hideSheetMock = hideSheet as jest.MockedFunction<typeof hideSheet>;
const savePubkyMock = savePubky as jest.MockedFunction<typeof savePubky>;
const signUpToHomeserverMock = signUpToHomeserver as jest.MockedFunction<typeof signUpToHomeserver>;
const generateMnemonicPhraseAndKeypairMock = generateMnemonicPhraseAndKeypair as jest.MockedFunction<
	typeof generateMnemonicPhraseAndKeypair
>;
const getSignedUpPubkysFromStoreMock = getSignedUpPubkysFromStore as jest.MockedFunction<
	typeof getSignedUpPubkysFromStore
>;
const homeserverPubkey = '8um71us3fyw6h8wbcxb5ar3rwusy1a6u49956ikzojg3gcwd1dty';

/** Ending it twice would end that of another action on the same pubky. */
const expectProcessingEndedOnce = (dispatch: jest.Mock): void => {
	const types = dispatch.mock.calls.map(([action]) => action.type);
	expect(types.filter(type => type === 'pubky/removeProcessing')).toHaveLength(1);
};

describe('handleSignupAction', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		generateMnemonicPhraseAndKeypairMock.mockResolvedValue(
			resultOk({
				mnemonic: 'one two three four five six seven eight nine ten eleven twelve',
				secret_key: 'secret-key',
				public_key: 'pubky-created',
				uri: 'pubky://pubky-created',
			}),
		);
	});

	it('signs up directly without delivering auth when auth params are absent', async () => {
		const dispatch = jest.fn();
		const setAddPubkyScreen = jest.fn();

		const result = await handleDirectSignupAction(
			{
				action: InputAction.DirectSignup,
				params: {
					homeserver: homeserverPubkey,
					inviteCode: 'ABCD-1234-WXYZ',
				},
			},
			{ dispatch, setAddPubkyScreen },
		);

		expect(result.isOk()).toBe(true);
		if (result.isOk()) {
			expect(result.value).toBe('pubky-created');
		}
		expect(setAddPubkyScreen).toHaveBeenCalledWith({ screen: 'Loading' });
		expect(savePubkyMock).toHaveBeenCalledWith(
			expect.objectContaining({
				pubky: 'pubky-created',
				secretKey: 'secret-key',
				signupToken: 'ABCD-1234-WXYZ',
				dispatch,
			}),
		);
		expect(signUpToHomeserverMock).toHaveBeenCalledWith({
			pubky: 'pubky-created',
			secretKey: 'secret-key',
			homeserver: homeserverPubkey,
			signupToken: 'ABCD-1234-WXYZ',
			dispatch,
		});
		expect(hideSheetMock).toHaveBeenCalledWith('add-pubky');
		expect(handleAuthActionMock).not.toHaveBeenCalled();
	});

	it('signs up directly without a signup token when st is absent', async () => {
		const dispatch = jest.fn();
		const setAddPubkyScreen = jest.fn();

		const result = await handleDirectSignupAction(
			{
				action: InputAction.DirectSignup,
				params: {
					homeserver: homeserverPubkey,
					inviteCode: '',
				},
			},
			{ dispatch, setAddPubkyScreen },
		);

		expect(result.isOk()).toBe(true);
		expect(signUpToHomeserverMock).toHaveBeenCalledWith({
			pubky: 'pubky-created',
			secretKey: 'secret-key',
			homeserver: homeserverPubkey,
			signupToken: '',
			dispatch,
		});
		expect(handleAuthActionMock).not.toHaveBeenCalled();
	});

	it('delivers auth after signup when auth params are present', async () => {
		const dispatch = jest.fn();
		const setAddPubkyScreen = jest.fn();
		const xCallback = { xSuccess: 'bitkit://signup/success' };

		const result = await handleSignupAction(
			{
				action: InputAction.Signup,
				params: {
					homeserver: homeserverPubkey,
					inviteCode: 'ABCD-1234-WXYZ',
					relay: 'wss://relay.example.com',
					secret: 'auth-secret',
					caps: ['pubky.app:read', 'pubky.app:write'],
					kind: 'signup_grant',
					clientId: 'shop.example/a?b=c',
					clientPublicKey: 'client-public-key',
					xCallback,
				},
			},
			{ dispatch, setAddPubkyScreen },
		);

		expect(result.isOk()).toBe(true);
		expect(handleAuthActionMock).toHaveBeenCalledWith(
			{
				action: InputAction.Auth,
				params: {
					relay: 'wss://relay.example.com',
					secret: 'auth-secret',
					caps: ['pubky.app:read', 'pubky.app:write'],
					kind: 'signin_grant',
					xCallback,
				},
				rawUrl:
					'pubkyauth://signin_grant?relay=wss%3A%2F%2Frelay.example.com&secret=auth-secret&caps=pubky.app%3Aread%2Cpubky.app%3Awrite&cid=shop.example%2Fa%3Fb%3Dc&cpk=client-public-key',
			},
			{ dispatch, setAddPubkyScreen, pubky: 'pubky-created', isDeeplink: false },
		);
		expectProcessingEndedOnce(dispatch);
	});

	it('preserves signed approval fields when signup transitions to signin', async () => {
		const dispatch = jest.fn();
		const setAddPubkyScreen = jest.fn();

		const result = await handleSignupAction(
			{
				action: InputAction.Signup,
				params: {
					homeserver: homeserverPubkey,
					inviteCode: 'ABCD-1234-WXYZ',
					relay: 'https://httprelay.pubky.app/inbox',
					caps: ['/priv/example.app/:rwe'],
					kind: 'signup_grant',
					clientId: 'example.app',
					clientPublicKey: 'client-public-key',
					approvalFormat: 'signed_approval_v1',
					ephemeralPublicKey: 'ephemeral-public-key',
				},
			},
			{ dispatch, setAddPubkyScreen },
		);

		expect(result.isOk()).toBe(true);
		expect(handleAuthActionMock).toHaveBeenCalledWith(
			{
				action: InputAction.Auth,
				params: {
					relay: 'https://httprelay.pubky.app/inbox',
					secret: undefined,
					caps: ['/priv/example.app/:rwe'],
					kind: 'signin_grant',
					xCallback: undefined,
				},
				rawUrl:
					'pubkyauth://signin_grant?relay=https%3A%2F%2Fhttprelay.pubky.app%2Finbox&caps=%2Fpriv%2Fexample.app%2F%3Arwe&cid=example.app&cpk=client-public-key&af=v1&epk=ephemeral-public-key',
			},
			{ dispatch, setAddPubkyScreen, pubky: 'pubky-created', isDeeplink: false },
		);
	});

	it('signs up for no app whose sign-in it would refuse for its client ID', async () => {
		const result = await handleSignupAction(
			{
				action: InputAction.Signup,
				params: {
					homeserver: homeserverPubkey,
					inviteCode: 'ABCD-1234-WXYZ',
					relay: 'https://httprelay.pubky.app/inbox',
					caps: ['/pub/example.app/:rw'],
					kind: 'signup_grant',
					clientId: 'reserved',
					xCallback: { xError: 'app://error' },
				},
			},
			{ dispatch: jest.fn(), setAddPubkyScreen: jest.fn() },
		);

		expect(result.isErr() && result.error.message).toBe('auth.dispatchRefused.any');
		expect(generateMnemonicPhraseAndKeypairMock).not.toHaveBeenCalled();
		expect(signUpToHomeserverMock).not.toHaveBeenCalled();
		expect(openXError).toHaveBeenCalledWith({ xError: 'app://error' }, 'SIGNUP_FAILED', 'auth.dispatchRefused.any');
	});

	it('keeps the signup error visible for direct signup failures even when existing pubkys are present', async () => {
		const { err } = require('@synonymdev/result');
		const dispatch = jest.fn();
		const setAddPubkyScreen = jest.fn();
		signUpToHomeserverMock.mockResolvedValueOnce(err(new Error('Invite code was already used')));
		getSignedUpPubkysFromStoreMock.mockReturnValueOnce({
			'pubky-existing': {
				name: '',
				image: '',
				homeserver: homeserverPubkey,
				signedUp: true,
				sessions: [],
				signupToken: '',
				backupPreference: EBackupPreference.encryptedFile,
				isBackedUp: false,
			},
		});

		const result = await handleDirectSignupAction(
			{
				action: InputAction.DirectSignup,
				params: {
					homeserver: homeserverPubkey,
					inviteCode: 'ABCD-1234-WXYZ',
				},
			},
			{ dispatch, setAddPubkyScreen },
		);

		expect(result.isErr()).toBe(true);
		expect(hideSheetMock).not.toHaveBeenCalled();
		expect(handleAuthActionMock).not.toHaveBeenCalled();
		expectProcessingEndedOnce(dispatch);
	});
});
