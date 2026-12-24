import { InputAction, parseInput } from '../src/utils/inputParser';
import { EBackupPreference } from '../src/types/pubky';
import { ok, err } from '@synonymdev/result';
import * as Pubky from '@synonymdev/react-native-pubky';
import type { PubkyDeepLinkDetails } from '@synonymdev/react-native-pubky';

jest.mock('@synonymdev/react-native-pubky');

const parseDeepLinkMock = Pubky.parseDeepLink as jest.MockedFunction<typeof Pubky.parseDeepLink>;
const mnemonicPhraseToKeypairMock = Pubky.mnemonicPhraseToKeypair as jest.MockedFunction<
	typeof Pubky.mnemonicPhraseToKeypair
>;
const getPublicKeyFromSecretKeyMock = Pubky.getPublicKeyFromSecretKey as jest.MockedFunction<
	typeof Pubky.getPublicKeyFromSecretKey
>;
const homeserverPubkey = '8um71us3fyw6h8wbcxb5ar3rwusy1a6u49956ikzojg3gcwd1dty';
const mockDeepLink = (details: PubkyDeepLinkDetails): void => {
	parseDeepLinkMock.mockResolvedValue(ok(details));
};

describe('parseInput', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		parseDeepLinkMock.mockResolvedValue(err('not a deeplink'));
		mnemonicPhraseToKeypairMock.mockResolvedValue(err('not a mnemonic'));
		getPublicKeyFromSecretKeyMock.mockResolvedValue(err('not a secret key'));
	});

	it.each([
		['scan', 'pubkyauth://parent_grant?'],
		['deeplink', 'pubkyring://pubkyauth://parent_grant?'],
		['deeplink', 'pubkyring://parent_grant/?'],
	] as const)('preserves the parent request from %s using %s', async (source, prefix) => {
		const url =
			'pubkyauth://parent_grant?cid=accounts&cpk=holder&epk=recipient&caps=%2Fpub%2F%3Arw&relay=https%3A%2F%2Frelay.example%2Finbox%3Fa%3D1%26b%3D2';
		mockDeepLink({
			kind: 'parent_grant',
			scheme: 'pubkyauth',
			url,
			relay: 'https://relay.example/inbox?a=1&b=2',
			client_id: 'accounts',
			client_public_key: 'holder',
			ephemeral_public_key: 'recipient',
			capabilities: [{ path: '/pub/', permission: 'rw' }],
		});
		const input = url.replace('pubkyauth://parent_grant?', prefix);
		expect(await parseInput(input, source)).toMatchObject({
			action: InputAction.Auth,
			data: { rawUrl: url, params: { kind: 'parent_grant' } },
		});
		expect(parseDeepLinkMock).toHaveBeenCalledWith(url);
	});

	it('rejects a parent that the native parser cannot validate', async () => {
		expect((await parseInput('pubkyauth://parent_grant?cid=accounts', 'scan')).action).toBe(
			InputAction.Unknown,
		);
	});

	it('extracts invite codes from URLs without losing x-callback parameters', async () => {
		const xSuccess = 'pubky://invite/accepted?token=abc&next=home';
		const rawInput = `https://example.com/invite/ABCD-1234-WXYZ?x-success=${encodeURIComponent(xSuccess)}`;

		const parsed = await parseInput(rawInput, 'scan');

		expect(parsed.action).toBe(InputAction.Invite);
		expect(parsed.data).toEqual({
			action: InputAction.Invite,
			params: {
				inviteCode: 'ABCD-1234-WXYZ',
				xCallback: {
					xSuccess,
					xError: undefined,
					xCancel: undefined,
					xSource: undefined,
				},
			},
		});
		expect(parseDeepLinkMock).toHaveBeenCalledWith(
			'https://example.com/invite/ABCD-1234-WXYZ?x-success=pubky://invite/accepted?token=abc&next=home',
		);
	});

	it('reads the callbacks of an invite up to the fragment, and none inside another value', async () => {
		const link = 'https://example.com/invite/ABCD-1234-WXYZ?next=a?x-cancel=other://no&x-success=pubky://a+b%20c#top';
		const { data } = await parseInput(link, 'scan');
		expect(data.action === InputAction.Invite && data.params.xCallback).toEqual({ xSuccess: 'pubky://a+b c' });
	});

	it.each(['x-success', 'x-success='])('takes the older callback of an invite with an empty %s', async empty => {
		const link = `https://example.com/invite/ABCD-1234-WXYZ?${empty}&callback=pubky://done`;
		const { data } = await parseInput(link, 'scan');
		expect(data.action === InputAction.Invite && data.params.xCallback).toEqual({ xSuccess: 'pubky://done' });
	});

	it('parses standalone invite codes', async () => {
		const parsed = await parseInput('ABCD-1234-WXYZ', 'clipboard');

		expect(parsed).toMatchObject({
			action: InputAction.Invite,
			data: {
				action: InputAction.Invite,
				params: {
					inviteCode: 'ABCD-1234-WXYZ',
				},
			},
			source: 'clipboard',
			rawInput: 'ABCD-1234-WXYZ',
		});
		expect(parseDeepLinkMock).toHaveBeenCalledWith('ABCD-1234-WXYZ');
	});

	it('parses pubkyring invite deeplinks', async () => {
		const rawInput = 'pubkyring://invite/AZ3B-1D37-3SA0';
		const parsed = await parseInput(rawInput, 'clipboard');

		expect(parsed).toMatchObject({
			action: InputAction.Invite,
			data: {
				action: InputAction.Invite,
				params: {
					inviteCode: 'AZ3B-1D37-3SA0',
				},
			},
			source: 'clipboard',
			rawInput,
		});
		expect(parseDeepLinkMock).toHaveBeenCalledWith(rawInput);
	});

	it('parses migration deeplinks before stripping protocols', async () => {
		const parsed = await parseInput('pubkyring://migrate/?index=2&total=5&key=pubky-key-2', 'scan');

		expect(parsed).toEqual({
			action: InputAction.Migrate,
			data: {
				action: InputAction.Migrate,
				params: {
					index: 2,
					total: 5,
					key: 'pubky-key-2',
				},
			},
			source: 'scan',
			rawInput: 'pubkyring://migrate/?index=2&total=5&key=pubky-key-2',
		});
	});

	it('parses signup deeplinks with decoded fields, caps, and callbacks', async () => {
		const xSuccess = 'bitkit://signup/success?nonce=abc&next=home';
		const rawInput =
			'pubkyring://signup?' +
			`hs=${homeserverPubkey}` +
			'&st=ABCD-1234-WXYZ' +
			`&relay=${encodeURIComponent('wss://relay.example.com')}` +
			'&secret=secret-value' +
			'&caps=pubky.app:read,pubky.app:write' +
			`&x-success=${encodeURIComponent(xSuccess)}` +
			'&x-source=Bitkit';
		mockDeepLink({
			scheme: 'pubkyauth',
			kind: 'signup',
			url: rawInput.replace('pubkyring://', 'pubkyauth://'),
			homeserver: homeserverPubkey,
			signup_token: 'ABCD-1234-WXYZ',
			relay: 'wss://relay.example.com',
			secret: 'secret-value',
			capabilities: [
				{ path: 'pubky.app', permission: 'read' },
				{ path: 'pubky.app', permission: 'write' },
			],
			x_success: xSuccess,
			x_source: 'Bitkit',
		});

		const parsed = await parseInput(rawInput, 'deeplink');

		expect(parseDeepLinkMock).toHaveBeenCalledWith(expect.stringContaining('pubkyauth://signup?'));
		expect(parsed.action).toBe(InputAction.Signup);
		expect(parsed.data).toEqual({
			action: InputAction.Signup,
			params: {
				homeserver: homeserverPubkey,
				inviteCode: 'ABCD-1234-WXYZ',
				relay: 'wss://relay.example.com',
				secret: 'secret-value',
				caps: ['pubky.app:read', 'pubky.app:write'],
				kind: 'signup',
				xCallback: {
					xSuccess,
					xError: undefined,
					xCancel: undefined,
					xSource: 'Bitkit',
				},
			},
		});
	});

	it('preserves signup grant auth intent from the Pubky deeplink parser', async () => {
		const rawInput =
			'pubkyauth://signup_grant?' +
			`hs=${homeserverPubkey}` +
			`&relay=${encodeURIComponent('wss://relay.example.com')}` +
			'&secret=secret-value' +
			'&caps=pubky.app:write&cid=shop.example&cpk=client-public-key';
		mockDeepLink({
			scheme: 'pubkyauth',
			kind: 'signup_grant',
			client_id: 'shop.example',
			client_public_key: 'client-public-key',
			url: rawInput,
			homeserver: homeserverPubkey,
			relay: 'wss://relay.example.com',
			secret: 'secret-value',
			capabilities: [{ path: 'pubky.app', permission: 'write' }],
		});

		const parsed = await parseInput(rawInput, 'deeplink');

		expect(parsed.action).toBe(InputAction.Signup);
		expect(parsed.data).toEqual({
			action: InputAction.Signup,
			params: {
				homeserver: homeserverPubkey,
				inviteCode: '',
				relay: 'wss://relay.example.com',
				secret: 'secret-value',
				caps: ['pubky.app:write'],
				kind: 'signup_grant',
				clientId: 'shop.example',
				clientPublicKey: 'client-public-key',
				xCallback: undefined,
			},
		});
	});

	it('parses direct signup deeplinks without auth parameters', async () => {
		const rawInput = 'pubkyauth://direct_signup?' + `hs=${homeserverPubkey}` + '&st=ABCD-1234-WXYZ';
		mockDeepLink({
			scheme: 'pubkyauth',
			kind: 'direct_signup',
			url: rawInput,
			homeserver: homeserverPubkey,
			signup_token: 'ABCD-1234-WXYZ',
		});

		const parsed = await parseInput(rawInput, 'scan');

		expect(parsed.action).toBe(InputAction.DirectSignup);
		expect(parsed.data).toEqual({
			action: InputAction.DirectSignup,
			params: {
				homeserver: homeserverPubkey,
				inviteCode: 'ABCD-1234-WXYZ',
				xCallback: undefined,
			},
		});
	});

	it('parses direct signup deeplinks without signup tokens', async () => {
		const rawInput = `pubkyauth://direct_signup?hs=${homeserverPubkey}`;
		mockDeepLink({
			scheme: 'pubkyauth',
			kind: 'direct_signup',
			url: rawInput,
			homeserver: homeserverPubkey,
		});

		const parsed = await parseInput(rawInput, 'scan');

		expect(parsed.action).toBe(InputAction.DirectSignup);
		expect(parsed.data).toEqual({
			action: InputAction.DirectSignup,
			params: {
				homeserver: homeserverPubkey,
				inviteCode: '',
				xCallback: undefined,
			},
		});
	});

	it('routes signup deeplinks without auth parameters when accepted by Pubky parser', async () => {
		const rawInput = `pubkyauth://signup?hs=${homeserverPubkey}&st=ABCD-1234-WXYZ`;
		mockDeepLink({
			scheme: 'pubkyauth',
			kind: 'signup',
			url: rawInput,
			homeserver: homeserverPubkey,
			signup_token: 'ABCD-1234-WXYZ',
		});

		const parsed = await parseInput(rawInput, 'scan');

		expect(parsed.action).toBe(InputAction.DirectSignup);
		expect(parsed.data).toEqual({
			action: InputAction.DirectSignup,
			params: {
				homeserver: homeserverPubkey,
				inviteCode: 'ABCD-1234-WXYZ',
				xCallback: undefined,
			},
		});
	});

	it('parses signin deeplinks through the Pubky deeplink parser', async () => {
		const xCancel = 'bitkit://auth/cancel?nonce=abc&reason=user';
		mockDeepLink({
			scheme: 'pubkyauth',
			relay: 'wss://relay.example.com',
			secret: 'auth-secret',
			kind: 'signin',
			url: 'pubkyauth://signin?caps=ignored-by-mock',
			capabilities: [
				{ path: '/pub/pubky.app/profile.json', permission: 'read' },
				{ path: '/pub/pubky.app/session.json', permission: 'write' },
			],
			x_cancel: xCancel,
		});
		const rawInput =
			'pubkyring://signin?' +
			'caps=ignored-by-mock' +
			'&secret=auth-secret' +
			`&relay=${encodeURIComponent('wss://relay.example.com')}` +
			`&x-cancel=${encodeURIComponent(xCancel)}`;

		const parsed = await parseInput(rawInput, 'deeplink');

		expect(parseDeepLinkMock).toHaveBeenCalledWith(expect.stringContaining('pubkyauth://signin?'));
		expect(parsed.action).toBe(InputAction.Auth);
		expect(parsed.data).toEqual({
			action: InputAction.Auth,
			params: {
				relay: 'wss://relay.example.com',
				secret: 'auth-secret',
				kind: 'signin',
				homeserver: undefined,
				signupToken: undefined,
				caps: ['/pub/pubky.app/profile.json:read', '/pub/pubky.app/session.json:write'],
				xCallback: {
					xSuccess: undefined,
					xError: undefined,
					xCancel,
					xSource: undefined,
				},
			},
			rawUrl: expect.stringContaining('pubkyauth://signin?'),
		});
	});

	it('preserves grant auth intent from the Pubky deeplink parser', async () => {
		mockDeepLink({
			scheme: 'pubkyauth',
			relay: 'wss://relay.example.com',
			secret: 'auth-secret',
			kind: 'signin_grant',
			url: 'pubkyauth://signin_grant?caps=ignored-by-mock',
			capabilities: [{ path: '/pub/pubky.app/session.json', permission: 'write' }],
		});

		const rawInput =
			'pubkyauth://signin_grant?caps=ignored-by-mock&secret=auth-secret&relay=wss://relay.example.com';

		const parsed = await parseInput(rawInput, 'scan');

		expect(parseDeepLinkMock).toHaveBeenCalledWith(rawInput);
		expect(parsed.action).toBe(InputAction.Auth);
		expect(parsed.data).toEqual({
			action: InputAction.Auth,
			params: {
				relay: 'wss://relay.example.com',
				secret: 'auth-secret',
				kind: 'signin_grant',
				homeserver: undefined,
				signupToken: undefined,
				caps: ['/pub/pubky.app/session.json:write'],
				xCallback: undefined,
			},
			rawUrl: rawInput,
		});
	});

	it('parses signed grant auth without a legacy relay secret', async () => {
		const rawInput =
			'pubkyauth://signin_grant?caps=%2Fpriv%2Fexample.app%2F%3Arwe&relay=https%3A%2F%2Fhttprelay.pubky.app%2Finbox&cid=example.app&cpk=client-pubky&af=v1&epk=ephemeral-public-key';
		mockDeepLink({
			scheme: 'pubkyauth',
			kind: 'signin_grant',
			url: rawInput,
			relay: 'https://httprelay.pubky.app/inbox',
			client_id: 'example.app',
			client_public_key: 'client-pubky',
			approval_format: 'signed_approval_v1',
			ephemeral_public_key: 'ephemeral-public-key',
			capabilities: [{ path: '/priv/example.app/', permission: 'rwe' }],
		});

		const parsed = await parseInput(rawInput, 'scan');

		expect(parsed.action).toBe(InputAction.Auth);
		expect(parsed.data).toEqual({
			action: InputAction.Auth,
			params: {
				relay: 'https://httprelay.pubky.app/inbox',
				secret: undefined,
				kind: 'signin_grant',
				homeserver: undefined,
				signupToken: undefined,
				caps: ['/priv/example.app/:rwe'],
				xCallback: undefined,
			},
			rawUrl: decodeURIComponent(rawInput),
		});
	});

	describe('leaves the values of a sign-in with a Paykit request as its app encoded them', () => {
		const link = (callback: string): string =>
			'signin_grant?caps=%2Fpub%2Fexample.app%2F%3Arw&secret=s&relay=https%3A%2F%2Frelay.example%2Finbox&cid=example.app&x-success=' +
			encodeURIComponent(callback) +
			'&x-pubky-dispatch-request=e30';

		it.each([
			// Decoded, the fragment would end the link before its request.
			['a fragment in its callback', link('https://example.app/done#paid')],
			// Decoded, it would be a parameter of the link itself.
			['a Dispatch in its callback', link('https://example.app/?a=1&x-pubky-dispatch-origin=https://other.example')],
		])('with %s', async (_, request) => {
			const url = `pubkyauth://${request}`;
			const ringUrl = `pubkyring://${request}`;
			mockDeepLink({
				scheme: 'pubkyauth',
				kind: 'signin_grant',
				url,
				relay: 'https://relay.example/inbox',
				secret: 's',
				client_id: 'example.app',
				capabilities: [{ path: '/pub/example.app/', permission: 'rw' }],
			});
			const inputs = [
				[url, url],
				[`pubkyring://${url}`, url],
				[`pubkyring://${encodeURIComponent(url)}`, url],
				[ringUrl, ringUrl],
				[encodeURIComponent(ringUrl), ringUrl],
			];
			for (const [input, rawUrl] of inputs) {
				const parsed = await parseInput(input, 'deeplink');
				expect(parsed.data).toMatchObject({ rawUrl, params: { kind: 'signin_grant' } });
				expect(parseDeepLinkMock).toHaveBeenLastCalledWith(rawUrl);
			}
		});
	});

	it('parses grant auth deeplinks through the Pubky deeplink parser', async () => {
		mockDeepLink({
			scheme: 'pubkyauth',
			kind: 'signin_grant',
			url: 'pubkyauth://signin_grant?caps=ignored-by-mock',
			relay: 'wss://relay.example.com',
			secret: 'auth-secret',
			client_id: 'pubky.app',
			client_public_key: 'client-pubky',
			capabilities: [{ path: '/pub/pubky.app/session.json', permission: 'write' }],
		});

		const rawInput =
			'pubkyauth://signin_grant?caps=ignored-by-mock&secret=auth-secret&relay=wss://relay.example.com';

		const parsed = await parseInput(rawInput, 'scan');

		expect(parseDeepLinkMock).toHaveBeenCalledWith(rawInput);
		expect(parsed.action).toBe(InputAction.Auth);
		expect(parsed.data).toEqual({
			action: InputAction.Auth,
			params: {
				relay: 'wss://relay.example.com',
				secret: 'auth-secret',
				kind: 'signin_grant',
				homeserver: undefined,
				signupToken: undefined,
				caps: ['/pub/pubky.app/session.json:write'],
				xCallback: undefined,
			},
			rawUrl: rawInput,
		});
	});

	it('parses direct signup deeplinks through the Pubky deeplink parser', async () => {
		mockDeepLink({
			scheme: 'pubkyauth',
			kind: 'direct_signup',
			url: `pubkyauth://direct_signup?hs=${homeserverPubkey}&st=ABCD-1234-WXYZ`,
			homeserver: homeserverPubkey,
			signup_token: 'ABCD-1234-WXYZ',
		});

		const rawInput = `pubkyauth://direct_signup?hs=${homeserverPubkey}&st=ABCD-1234-WXYZ`;

		const parsed = await parseInput(rawInput, 'scan');

		expect(parseDeepLinkMock).toHaveBeenCalledWith(rawInput);
		expect(parsed.action).toBe(InputAction.DirectSignup);
		expect(parsed.data).toEqual({
			action: InputAction.DirectSignup,
			params: {
				homeserver: homeserverPubkey,
				inviteCode: 'ABCD-1234-WXYZ',
				xCallback: undefined,
			},
		});
	});

	it('parses secret export deeplinks through the Pubky deeplink parser', async () => {
		mockDeepLink({
			scheme: 'pubkyring',
			kind: 'secret_export',
			url: 'pubkyring://secret_export?secret=secret-value',
			secret: 'secret-value',
		});

		const rawInput = 'pubkyring://secret_export?secret=secret-value';

		const parsed = await parseInput(rawInput, 'deeplink');

		expect(parsed).toEqual({
			action: InputAction.Import,
			data: {
				action: InputAction.Import,
				params: {
					data: 'secret-value',
					backupPreference: EBackupPreference.encryptedFile,
				},
			},
			source: 'deeplink',
			rawInput,
		});
	});

	it('normalizes valid recovery phrases for import', async () => {
		mnemonicPhraseToKeypairMock.mockResolvedValue(
			ok({ secret_key: 'secret-key', public_key: 'public-key', uri: 'pubky://public-key' }),
		);

		const parsed = await parseInput(
			'one-two_three+four five six seven eight nine ten eleven twelve',
			'clipboard',
		);

		expect(parsed).toEqual({
			action: InputAction.Import,
			data: {
				action: InputAction.Import,
				params: {
					data: 'one two three four five six seven eight nine ten eleven twelve',
					backupPreference: EBackupPreference.recoveryPhrase,
				},
			},
			source: 'clipboard',
			rawInput: 'one-two_three+four five six seven eight nine ten eleven twelve',
		});
	});
});
