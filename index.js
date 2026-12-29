import { AppRegistry } from 'react-native';
import Root from './Root';
import { AuthLinkRoot, PasskeyConsentRoot } from './src/ConsentRoots';
import { name as appName } from './app.json';

AppRegistry.registerComponent(appName, () => Root);
AppRegistry.registerComponent('PubkyPasskeyConsent', () => PasskeyConsentRoot);
AppRegistry.registerComponent('PubkyAuthLink', () => AuthLinkRoot);
