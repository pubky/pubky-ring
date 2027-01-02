import type { PubkyAuthDetails } from '@synonymdev/react-native-pubky';
import type { InputSource, ParsedInput, XCallbackParams } from '../utils/inputParser.ts';
import type { GrantInfo } from '../types/pubky.ts';

export type SheetId =
	| 'backup'
	| 'auth'
	| 'enable-passkey'
	| 'delete-pubky'
	| 'edit-pubky'
	| 'add-pubky'
	| 'migrate'
	| 'revoke-grant'
	| 'legacy-sunset'
	| 'use-external-pubky';

export type BackupFileScreenParams = {
	pubky: string;
};

export type ImportFileScreenParams = {
	fileName: string;
	fileDate?: number;
	content: string;
};

export interface RecoveryPhraseScreenPayload {
	pubky: string;
}

export interface ConfirmAuthPayload {
	pubky: string;
	authUrl: string;
	authDetails: PubkyAuthDetails;
	xCallback?: XCallbackParams;
	isDeeplink?: boolean;
	/** The request asks to write the files this Ring manages the pubky with: the review warns of it. */
	managementWarning?: boolean;
}

export interface DeletePubkySheetParams {
	pubky: string;
}

export interface BackupPreferenceScreenPayload {
	pubky: string;
}

export type BackupStackParamList = {
	BackupPreferenceScreen: BackupPreferenceScreenPayload;
	BackupFileScreen: BackupFileScreenParams;
	RecoveryPhraseScreen: RecoveryPhraseScreenPayload;
};

export type BackupSheetScreenParams = {
	[TRouteName in keyof BackupStackParamList]: {
		screen: TRouteName;
		params: BackupStackParamList[TRouteName];
	};
}[keyof BackupStackParamList];

export type BackupSheetParams = BackupSheetScreenParams;

export interface EditPubkySheetParams {
	pubky: string;
	// Only the key-generation flow can skip initial homeserver discovery.
	justCreated?: boolean;
}

export type EditPubkyStackParamList = {
	Main: EditPubkySheetParams;
	SelectServer: EditPubkySheetParams;
	Scanner: undefined;
};

export type AddPubkyImportSuccessParams = {
	pubky: string;
	isNewPubky: boolean;
	isMigration?: false;
};

export type AddPubkyMigrationSuccessParams = {
	isMigration: true;
	pubkys: string[];
	totalCount: number;
	failedCount?: number;
};

export type AddPubkyScannerParams = {
	mode: 'signup' | 'import';
};

export type AddPubkyStackParamList = {
	Main: undefined;
	Loading: undefined;
	Scanner: AddPubkyScannerParams;
	PubkyReview: {
		pubky: string;
		justCreated?: boolean;
	};
	ImportOptions: undefined;
	ImportFileScreen: ImportFileScreenParams;
	ImportMnemonic: undefined;
	ImportSuccess: AddPubkyImportSuccessParams | AddPubkyMigrationSuccessParams;
};

export type AddPubkySheetScreenParams = {
	[TRouteName in keyof AddPubkyStackParamList]: undefined extends AddPubkyStackParamList[TRouteName]
		? {
				screen: TRouteName;
				params?: AddPubkyStackParamList[TRouteName];
			}
		: {
				screen: TRouteName;
				params: AddPubkyStackParamList[TRouteName];
			};
}[keyof AddPubkyStackParamList];

export type AddPubkySheetParams = AddPubkySheetScreenParams | undefined;

export interface SelectPubkyPayload {
	deepLink: string;
	source: InputSource;
}

export type AuthScannerParams = {
	pubky: string;
};

export type AuthStackParamList = {
	SelectPubky: SelectPubkyPayload;
	ConfirmAuth: ConfirmAuthPayload;
	Scanner: AuthScannerParams;
};

export type AuthSheetScreenParams = {
	[TRouteName in keyof AuthStackParamList]: {
		screen: TRouteName;
		params: AuthStackParamList[TRouteName];
	};
}[keyof AuthStackParamList];

export type AuthSheetParams = AuthSheetScreenParams;

export type MigrateStackParamList = {
	QRCode: undefined;
	Scanner: undefined;
};

export type MigrateSheetScreenParams = {
	screen: keyof MigrateStackParamList;
};

export type MigrateSheetParams = MigrateSheetScreenParams | undefined;

export type UseExternalPubkySheetParams = {
	pubky: string;
	sourceApp: string;
};

export type LegacySunsetSheetParams = {
	apkUrl: string;
};

export type RevokeGrantSheetParams = {
	pubky: string;
	sessionId: string;
	grant: GrantInfo;
};

export interface PendingPasskeyAuth {
	parsedInput: ParsedInput;
	pubky?: string;
}

export type EnablePasskeySheetParams = {
	pendingAuth: PendingPasskeyAuth;
};

export type SheetParamsById = {
	backup: BackupSheetParams;
	auth: AuthSheetParams;
	'enable-passkey': EnablePasskeySheetParams;
	'delete-pubky': DeletePubkySheetParams;
	'edit-pubky': EditPubkySheetParams;
	'add-pubky': AddPubkySheetParams;
	migrate: MigrateSheetParams;
	'revoke-grant': RevokeGrantSheetParams;
	'legacy-sunset': LegacySunsetSheetParams;
	'use-external-pubky': UseExternalPubkySheetParams;
};
