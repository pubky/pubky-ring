export const IS_STAGING = __DEV__;
export const STAGING_HOMESERVER = 'ufibwbmed6jeq9k4p583go95wofakh9fwpp4k734trq79pd9u1uy';
export const PRODUCTION_HOMESERVER = '8um71us3fyw6h8wbcxb5ar3rwusy1a6u49956ikzojg3gcwd1dty';
export const STAGING_APP_URL = 'https://staging.pubky.app';
export const PRODUCTION_APP_URL = 'https://pubky.app';
export const STAGING_APP_HOST = STAGING_APP_URL.replace('https://', '');
export const PRODUCTION_APP_HOST = PRODUCTION_APP_URL.replace('https://', '');
export const DEFAULT_HOMESERVER = IS_STAGING ? STAGING_HOMESERVER : PRODUCTION_HOMESERVER;
export const PUBKY_APP_URL = IS_STAGING ? STAGING_APP_URL : PRODUCTION_APP_URL;
export const TERMS_OF_USE = 'https://synonym.to/pubky-ring-privacy-policy';

// Timing constants for consistent animations and delays
export const NAVIGATION_ANIMATION_DURATION = 200; // Duration for screen transition animations
export const LONG_TOAST_MS = 8000; // A toast with a text of four or five lines: twice as long as any other

export const BACKUP_PASSWORD_CHAR_MIN = 6; // Minimum characters for file backup password

// Cross-app shared pubky records
export const SHARED_PUBKY_SERVICE = 'pubky.shared.v1';
export const RING_SOURCE_APP = 'app.pubkyring';
export const BITKIT_SOURCE_APPS = ['to.bitkit', 'to.bitkit.tnet', 'to.bitkit.dev'];

// The client ID the Dispatch signer signs in with. Authorized Apps leaves its sign-ins out.
export const SIGNER_CLIENT_ID = 'pubky.ring.dispatch-signer';
