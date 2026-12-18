import React, { memo, ReactElement } from 'react';
import { StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import { TextSmM, TextXsM } from '../theme/typography';
import { escapeGrantText } from '../utils/sessionDisplay.ts';
import { Check, Globe, Info } from '../icons/index.ts';
import type { DispatchEnrollmentReview } from '../utils/dispatch.ts';
import PermissionCard from './PermissionCard.tsx';
import { authRequestStyles } from './AuthRequestContent.tsx';

/** What an app's Paykit enrollment asks for, and the Dispatch that keeps it. */
const DispatchEnrollmentCard = ({ review }: { review: DispatchEnrollmentReview }): ReactElement => {
	const { t } = useTranslation();
	return (
		<>
			<PermissionCard testID="DispatchEnrollmentScopes">
				<TextXsM style={authRequestStyles.sectionTitle}>{t('auth.dispatchPaykit')}</TextXsM>
				<TextSmM style={authRequestStyles.sectionTitle}>{t('auth.dispatchPaykitDescription')}</TextSmM>
				<View style={styles.list}>
					{review.scopes.map(scope => (
						<View key={scope} style={authRequestStyles.permissionRow}>
							<Check size={16} />
							<TextSmM colorName="foreground" style={authRequestStyles.path}>
								{t(`auth.dispatchScopes.${scope}`, { defaultValue: escapeGrantText(scope) })}
							</TextSmM>
						</View>
					))}
				</View>
			</PermissionCard>
			<PermissionCard testID="DispatchEnrollmentServer">
				<TextXsM style={authRequestStyles.sectionTitle}>{t('auth.dispatchServer')}</TextXsM>
				<View style={authRequestStyles.permissionRow}>
					<Globe size={16} />
					<TextSmM colorName="foreground" style={authRequestStyles.path} selectable>
						{escapeGrantText(review.dispatchOrigin)}
					</TextSmM>
				</View>
				{!review.enrolled && (
					<View style={[authRequestStyles.permissionRow, styles.notice]}>
						<Info size={16} />
						<TextSmM style={authRequestStyles.path}>{t('auth.dispatchFirstEnrollment')}</TextSmM>
					</View>
				)}
			</PermissionCard>
		</>
	);
};

const styles = StyleSheet.create({
	list: { gap: 8 },
	notice: { marginTop: 8 },
});

export default memo(DispatchEnrollmentCard);
