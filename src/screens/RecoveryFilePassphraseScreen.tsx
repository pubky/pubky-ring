import React, { memo, ReactElement, useCallback, useMemo, useState } from 'react';
import { Keyboard, StyleSheet, View, TouchableOpacity } from 'react-native';
import { Trans, useTranslation } from 'react-i18next';
import { showToast } from '../utils/toast';
import { hideSheet } from '../sheets/sheetNavigation.tsx';
import Button from '../components/Button.tsx';
import { truncateStr } from '../utils/pubky.ts';
import { EBackupPreference } from '../types/pubky.ts';
import { usePubkyManagement } from '../hooks/usePubkyManagement.ts';
import { BACKUP_PASSWORD_CHAR_MIN } from '../utils/constants.ts';
import { TextBaseM, TextSmM, TextXsM, TextBaseB, TextXsB } from '../theme/typography';
import { SheetScreen } from '../components/Sheet.tsx';
import type { BackupFileScreenParams, ImportFileScreenParams, SheetId } from '../sheets/types.ts';
import { Eye, EyeOff, Key } from '../icons/index.ts';
import { backupPubky } from '../utils/rnfs.ts';
import { generateBackupFileName } from '../utils/helpers.ts';
import { importPubky as importPubkyUtil } from '../utils/pubky.ts';
import { getStore } from '../utils/store-helpers.ts';
import { createRecoveryFile, decryptRecoveryFile } from '@synonymdev/react-native-pubky';
import { useDispatch } from 'react-redux';
import { getPubkyKeys } from '../store/selectors/pubkySelectors.ts';
import { useSensitiveAction } from '../hooks/useSensitiveAction';
import { usePrivacyCover } from '../hooks/usePrivacyCover';
import { getSecretForExport } from '../utils/secretExport';
import { assertNotAborted } from '../utils/deviceAuth';
import TextField from '../components/TextField.tsx';

const formatDate = (date: Date): string => {
	const day = date.getDate().toString().padStart(2, '0');
	const month = (date.getMonth() + 1).toString().padStart(2, '0'); // getMonth() is 0-based
	const year = date.getFullYear();
	const hours = date.getHours().toString().padStart(2, '0');
	const minutes = date.getMinutes().toString().padStart(2, '0');

	return `${day}/${month}/${year} at ${hours}:${minutes}`;
};

export type RecoveryFilePassphraseScreenProps = {
	promptPayload:
		| ({ mode: 'backup' } & BackupFileScreenParams)
		| ({ mode: 'import' } & ImportFileScreenParams);
	sheetId: SheetId;
	onImportSuccess: (pubky: string, isNewPubky: boolean) => void;
};

const RecoveryFilePassphraseScreen = ({
	promptPayload,
	sheetId,
	onImportSuccess,
}: RecoveryFilePassphraseScreenProps): ReactElement => {
	const { t } = useTranslation();
	const [password, setPassword] = useState('');
	const [showPassword, setShowPassword] = useState(false);
	usePrivacyCover(showPassword);
	const [error, setError] = useState<string>('');
	const { mode } = useMemo(() => promptPayload, [promptPayload]);
	const [loading, setLoading] = useState(false);
	const { run: runExport, cancel: cancelExport, error: exportError } = useSensitiveAction();
	const fileName = useMemo(
		() => (promptPayload.mode === 'import' ? promptPayload.fileName : ''),
		[promptPayload],
	);
	const fileDate = useMemo(
		() =>
			promptPayload.mode === 'import' && promptPayload.fileDate
				? formatDate(new Date(promptPayload.fileDate))
				: '',
		[promptPayload],
	);
	const pubky = useMemo(() => (promptPayload.mode === 'backup' ? promptPayload.pubky : ''), [promptPayload]);
	const dispatch = useDispatch();
	const { confirmPubkyBackup } = usePubkyManagement();

	const truncatedPubky = useMemo(() => {
		const res = truncateStr(pubky);
		return res.startsWith('pk:') ? res.slice(3) : res;
	}, [pubky]);

	const handleClose = useCallback(() => {
		cancelExport();
		hideSheet(sheetId);
	}, [cancelExport, sheetId]);

	const handleBackupSubmit = useCallback(
		async (signal: AbortSignal): Promise<void> => {
			const key = await getSecretForExport(pubky, signal, { includeMnemonic: false });

			const createRecoveryFileRes = await createRecoveryFile(key.secretKey, password);
			assertNotAborted(signal);
			if (createRecoveryFileRes.isErr()) {
				setError(createRecoveryFileRes.error.message);
				return;
			}

			let pubkyName;
			try {
				const name = getStore().pubky.pubkys[pubky]?.name;
				if (typeof name === 'string' && name.trim()) {
					pubkyName = name.toLowerCase().replace(/\s+/g, '-') + '-backup';
				}
			} catch {}

			const backupFileName = generateBackupFileName(pubkyName);
			assertNotAborted(signal);
			const backupRes = await backupPubky(createRecoveryFileRes.value, backupFileName, signal);
			assertNotAborted(signal);

			if (backupRes.isErr()) {
				setError(backupRes.error.message);
				return;
			}

			Keyboard.dismiss();
			setPassword('');
			setError('');
			confirmPubkyBackup(pubky, EBackupPreference.encryptedFile);
			showToast({
				type: 'success',
				title: t('backup.backupCreated'),
				description: `${backupFileName}.pkarr`,
			});
			hideSheet('backup');
		},
		[confirmPubkyBackup, password, pubky, t],
	);

	const handleImportSubmit = useCallback(async (): Promise<void> => {
		if (promptPayload.mode !== 'import') {
			return;
		}

		const decryptRes = await decryptRecoveryFile(promptPayload.content, password);
		if (decryptRes.isErr()) {
			setError(
				`Failed to decrypt file: ${decryptRes.error.message}. Please check your passphrase and try again.`,
			);
			return;
		}

		const currentPubkys = getPubkyKeys(getStore());
		const importRes = await importPubkyUtil({
			secretKey: decryptRes.value,
			dispatch,
		});

		if (importRes.isErr()) {
			setError(`Failed to import pubky after decryption: ${importRes.error.message}`);
			return;
		}

		const isNewPubky = !currentPubkys.includes(importRes.value);

		Keyboard.dismiss();
		setPassword('');
		setError('');
		onImportSuccess(importRes.value, isNewPubky);
	}, [dispatch, onImportSuccess, password, promptPayload]);

	const handleSubmit = useCallback(async () => {
		try {
			setLoading(true);
			// Only validate password length for backup creation
			if (mode === 'backup' && password.length < BACKUP_PASSWORD_CHAR_MIN) {
				const chars = BACKUP_PASSWORD_CHAR_MIN > 1 ? t('backup.characters') : t('backup.character');
				setError(t('backup.passwordMinLength', { min: BACKUP_PASSWORD_CHAR_MIN, chars }));
				return;
			}

			if (!password.trim()) {
				return;
			}

			if (mode === 'backup') {
				await runExport(handleBackupSubmit);
				return;
			}

			await handleImportSubmit();
		} finally {
			setLoading(false);
		}
	}, [handleBackupSubmit, handleImportSubmit, mode, password, runExport, t]);

	const title = useMemo(() => {
		switch (mode) {
			case 'backup':
				return t('backup.file.navTitle');
			case 'import':
				return t('import.title');
			default:
				return t('backup.backup');
		}
	}, [mode, t]);

	const message = useMemo(() => {
		switch (mode) {
			case 'backup':
				return t('backup.backupMessage');
			case 'import':
				return t('backup.importMessage');
			default:
				return '';
		}
	}, [mode, t]);

	const submitButtonText = useMemo(() => {
		switch (mode) {
			case 'backup':
				return t('backup.createBackup');
			case 'import':
				return t('import.importButton');
			default:
				return t('common.submit');
		}
	}, [mode, t]);

	const content = useMemo(() => {
		switch (mode) {
			case 'backup':
				return (
					<TextXsM style={styles.inputLabel} numberOfLines={1} ellipsizeMode="middle">
						<Trans
							t={t}
							i18nKey="backup.passphraseFor"
							components={{ accent: <TextXsB colorName="foreground" /> }}
							values={{ pubky: truncatedPubky }}
						/>
					</TextXsM>
				);
			case 'import':
				return (
					<View style={styles.row}>
						<View style={styles.keyContainer}>
							<Key />
						</View>
						<View style={styles.fileInfoContainer}>
							<TextBaseB numberOfLines={1} ellipsizeMode="middle">
								{fileName}
							</TextBaseB>
							{fileDate && <TextSmM colorName="mutedForeground">{fileDate.toUpperCase()}</TextSmM>}
						</View>
					</View>
				);
		}
	}, [fileDate, fileName, mode, t, truncatedPubky]);

	return (
		<SheetScreen id={sheetId} title={title}>
			<TextBaseM style={styles.message}>{message}</TextBaseM>
			{content}
			<TextField
				autoComplete="off"
				secureTextEntry={!showPassword}
				value={password}
				onChangeText={text => {
					setPassword(text);
					if (error) setError('');
				}}
				placeholder={t('backup.enterPassphrase')}
				autoFocus
				onSubmitEditing={handleSubmit}
				autoCapitalize="none"
				autoCorrect={false}
				textContentType="none"
				importantForAutofill="no"
				spellCheck={false}
				testID="BackupFilePassphraseInput"
				error={error || exportError}
				errorStyle={styles.errorText}
				rightElement={
					<TouchableOpacity
						testID="BackupFilePassphraseVisibilityButton"
						style={styles.eyeButton}
						activeOpacity={0.7}
						onPress={() => setShowPassword(!showPassword)}
					>
						{showPassword ? <Eye /> : <EyeOff />}
					</TouchableOpacity>
				}
			/>

			<View style={styles.buttonContainer}>
				<Button
					text={loading ? t('common.close') : t('common.cancel')}
					size="large"
					testID="BackupFileCancelButton"
					onPress={handleClose}
				/>
				<Button
					text={submitButtonText}
					size="large"
					variant="secondary"
					loading={loading}
					testID="BackupFileSubmitButton"
					onPress={handleSubmit}
					disabled={!password.trim() || (mode === 'backup' && password.length < BACKUP_PASSWORD_CHAR_MIN)}
				/>
			</View>
		</SheetScreen>
	);
};

const styles = StyleSheet.create({
	message: {
		marginBottom: 24,
	},
	inputLabel: {
		marginBottom: 8,
	},
	errorText: {
		marginTop: 16,
	},
	eyeButton: {
		padding: 12,
		marginHorizontal: 5,
	},
	row: {
		flexDirection: 'row',
		alignItems: 'center',
		marginBottom: 24,
	},
	keyContainer: {
		borderWidth: 1,
		borderRadius: 8,
		borderColor: 'rgba(255, 255, 255, 0.16)',
		height: 48,
		width: 48,
		marginRight: 16,
		alignItems: 'center',
		justifyContent: 'center',
	},
	fileInfoContainer: {
		flex: 1,
		marginRight: 24,
	},
	buttonContainer: {
		flexDirection: 'row',
		alignItems: 'center',
		gap: 12,
		marginTop: 24,
	},
});

export default memo(RecoveryFilePassphraseScreen);
