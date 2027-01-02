const { err } = require('@synonymdev/result');

module.exports = {
	__esModule: true,
	parseDeepLink: jest.fn(async () => err('not a deeplink')),
	grantDelegationSupport: jest.fn(),
	mnemonicPhraseToKeypair: jest.fn(async () => err('not a mnemonic')),
	getPublicKeyFromSecretKey: jest.fn(async () => err('not a secret key')),
	generateMnemonicPhraseAndKeypair: jest.fn(async () =>
		err('Mocked react-native-pubky.generateMnemonicPhraseAndKeypair was not configured for this test'),
	),
	republishHomeserver: jest.fn(async () =>
		err('Mocked react-native-pubky.republishHomeserver was not configured for this test'),
	),
	signOut: jest.fn(async () => err('Mocked react-native-pubky.signOut was not configured for this test')),
	isDispatchEnrollmentUrl: jest.fn(url => /^pubky(auth|ring):/i.test(url) && /[?&]x-pubky-dispatch-request=/.test(url.split('#')[0])),
	dispatchRefusal: jest.fn(error => /dispatch-refused\/([a-z-]+):/.exec(error.message ?? error)?.[1]),
	dispatchPending: jest.fn(error => /dispatch-pending\/([a-z-]+):/.exec(error.message ?? error)?.[1]),
	getHomeserver: jest.fn(async () =>
		err('Mocked react-native-pubky.getHomeserver was not configured for this test'),
	),
};
