// This Metro instance starts Ring on the local SDK testnet.
const path = require('node:path');
const config = require('../../metro.config');
const entry = path.join(config.projectRoot, 'index.js');

module.exports = {
	...config,
	resolver: {
		...config.resolver,
		resolveRequest(context, name, platform) {
			if (context.originModulePath === entry && name === './Root') {
				return { type: 'sourceFile', filePath: path.join(__dirname, 'TestnetRoot.tsx') };
			}
			const resolve = config.resolver.resolveRequest ?? context.resolveRequest;
			return resolve(context, name, platform);
		},
	},
};
