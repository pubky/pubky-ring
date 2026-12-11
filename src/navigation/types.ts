import { GrantInfo, Homeserver, Pubky } from '../types/pubky.ts';
import type {
	AddPubkySheetParams,
	AuthSheetParams,
	BackupSheetParams,
	DeletePubkySheetParams,
	EditPubkySheetParams,
	EnablePasskeySheetParams,
	LegacySunsetSheetParams,
	MigrateSheetParams,
	RevokeGrantSheetParams,
	UseExternalPubkySheetParams,
} from '../sheets/types.ts';

export interface PubkyData extends Pubky {
	pubky: string;
}

export type RootStackParamList = {
	TermsOfUse?: undefined;
	Onboarding: undefined;
	Home: undefined;
	About: undefined;
	Settings: undefined;
	Homeservers: undefined;
	HomeserverForm: { server?: Homeserver } | undefined;
	PubkyDetail: {
		pubky: string;
		index: number;
	};
	AuthorizedGrant: {
		pubky: string;
		sessionId: string;
		grant: GrantInfo;
	};
	BackupSheet: BackupSheetParams;
	AuthSheet: AuthSheetParams;
	EnablePasskeySheet: EnablePasskeySheetParams;
	DeletePubkySheet: DeletePubkySheetParams;
	EditPubkySheet: EditPubkySheetParams;
	AddPubkySheet: AddPubkySheetParams;
	MigrateSheet: MigrateSheetParams;
	RevokeGrantSheet: RevokeGrantSheetParams;
	LegacySunsetSheet: LegacySunsetSheetParams;
	UseExternalPubkySheet: UseExternalPubkySheetParams;
};
