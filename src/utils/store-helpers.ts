import type { Dispatch } from 'redux';
import { persistor, store } from '../store';
import { getAutoAuth } from '../store/selectors/settingsSelectors';
import { RootState } from '../types';
import {
	getAllPubkys,
	getPubky,
	isPubkySignedUp,
	getSignedUpPubkys,
	getPubkyKeyBySignupToken,
	canManagePubkyGrants,
} from '../store/selectors/pubkySelectors.ts';
import { setPubkyData } from '../store/slices/pubkysSlice.ts';
import { EBackupPreference, ISetPubkyData, Pubky, SessionToClear, TPubkys } from '../types/pubky.ts';
import { getAuthorizedGrantCount, getAuthorizedGrantsEntry } from '../store/selectors/authorizedGrantsSelectors.ts';
import type { AuthorizedGrantsEntry } from '../store/slices/authorizedGrantsSlice.ts';

export const getStore = (): RootState => store.getState();

/** For a call that needs it where there is no component. */
export const getDispatch = (): Dispatch => store.dispatch;

/** Saves now what was changed last. Otherwise that takes a moment, in which the app can be closed. */
export const flushStore = async (): Promise<void> => {
	await persistor.flush();
};

export const getAutoAuthFromStore = (): boolean => {
	return getAutoAuth(getStore()) ?? false;
};

export const getAuthorizedGrantCountFromStore = (pubky: string): number => {
	return getAuthorizedGrantCount(getStore(), pubky);
};

export const getAuthorizedGrantsEntryFromStore = (pubky: string): AuthorizedGrantsEntry => {
	return getAuthorizedGrantsEntry(getStore(), pubky);
};

export const canManagePubkyGrantsFromStore = (pubky: string): boolean => {
	const pubkyData = getPubkyDataFromStore(pubky);
	return Boolean(pubkyData && canManagePubkyGrants(pubkyData));
};

export const getAllPubkysFromStore = (): TPubkys => {
	return getAllPubkys(getStore());
};

export const getPubkyDataFromStore = (pubky: string): Pubky => {
	return getPubky(getStore(), pubky);
};

export const getSessionsToClearFromStore = (): SessionToClear[] => {
	return getStore().pubky.sessionsToClear;
};

export const setPubkyDataInStore = (pubky: string, data: ISetPubkyData): void => {
	store.dispatch(setPubkyData({ pubky, data }));
};

export const getIsPubkySignedUpFromStore = (pubky: string): boolean => {
	return isPubkySignedUp(getStore(), pubky);
};

export const getIsOnline = (): boolean => {
	return getStore().settings.isOnline ?? true;
};

export const getBackupPreference = (pubky: string): EBackupPreference => {
	return getStore().pubky.pubkys[pubky]?.backupPreference ?? EBackupPreference.encryptedFile;
};

export const getSignedUpPubkysFromStore = (): { [key: string]: Pubky } => {
	return getSignedUpPubkys(getStore());
};

export const getPubkyKeyBySignupTokenFromStore = (signupToken: string): string | null => {
	return getPubkyKeyBySignupToken(getStore(), signupToken);
};
