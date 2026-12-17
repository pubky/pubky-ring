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
	getHomeserver: jest.fn(async () =>
		err('Mocked react-native-pubky.getHomeserver was not configured for this test'),
	),
	publicStats: jest.fn(async () =>
		err('Mocked react-native-pubky.publicStats was not configured for this test'),
	),
	publicGetBytes: jest.fn(async () =>
		err('Mocked react-native-pubky.publicGetBytes was not configured for this test'),
	),
};
