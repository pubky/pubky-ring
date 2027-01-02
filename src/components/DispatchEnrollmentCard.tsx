import React, { memo, ReactElement } from 'react';
import { StyleSheet, View } from 'react-native';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { TextSmM, TextXsM } from '../theme/typography';
import { escapeGrantText } from '../utils/sessionDisplay.ts';
import { Check, Globe, Info } from '../icons/index.ts';
import type { DispatchEnrollmentReview } from '../utils/dispatch.ts';
import PermissionCard from './PermissionCard.tsx';
import GrantClientId from './GrantClientId';
import { authRequestStyles } from './AuthRequestContent.tsx';

const SCOPE_LABELS = {
	paykit_pay: 'auth.dispatchScopes.paykit_pay',
	paykit_request: 'auth.dispatchScopes.paykit_request',
	paykit_allowance: 'auth.dispatchScopes.paykit_allowance',
	paykit_allowance_execute: 'auth.dispatchScopes.paykit_allowance_execute',
	paykit_settlements: 'auth.dispatchScopes.paykit_settlements',
	paykit_recovery: 'auth.dispatchScopes.paykit_recovery',
	paykit_contacts: 'auth.dispatchScopes.paykit_contacts',
	paykit_manage_contacts: 'auth.dispatchScopes.paykit_manage_contacts',
} as const;
type ScopeLabel = (typeof SCOPE_LABELS)[keyof typeof SCOPE_LABELS];
const scopeLabel = (scope: string): ScopeLabel | undefined =>
	Object.hasOwn(SCOPE_LABELS, scope) ? (SCOPE_LABELS as Record<string, ScopeLabel>)[scope] : undefined;

/**
 * What a right allows. `paykit_request` bound to a shop's own label (a random name) covers just that
 * shop, without one it covers every shop. Any other right Ring doesn't know is shown as it is.
 */
const scopeText = (t: TFunction, scope: string): string => {
	if (/^paykit_request:[^:]+$/.test(scope)) return t('auth.dispatchScopes.paykit_request_shop');
	const text = scopeLabel(scope);
	return text ? t(text) : escapeGrantText(scope);
};

/** What an app's Paykit enrollment asks for, and the Dispatch that keeps it. */
const DispatchEnrollmentCard = ({ review }: { review: DispatchEnrollmentReview }): ReactElement => {
	const { t } = useTranslation();
	return (
		<>
			<PermissionCard testID="DispatchEnrollmentApp">
				<TextXsM style={authRequestStyles.sectionTitle}>{t('grants.appId')}</TextXsM>
				<GrantClientId value={review.clientId} />
			</PermissionCard>
			<PermissionCard testID="DispatchEnrollmentScopes">
				<TextSmM style={authRequestStyles.sectionTitle}>{t('auth.dispatchPermissions')}</TextSmM>
				<View style={styles.list}>
					{review.scopes.map(scope => (
						<View key={scope} style={authRequestStyles.permissionRow}>
							<Check size={16} />
							<TextSmM colorName="foreground" style={authRequestStyles.path}>
								{scopeText(t, scope)}
							</TextSmM>
						</View>
					))}
				</View>
				{review.renews && (
					<View style={[authRequestStyles.permissionRow, styles.notice]} testID="DispatchEnrollmentRenews">
						<Info size={16} />
						<TextSmM style={authRequestStyles.path}>{t('auth.dispatchRenews')}</TextSmM>
					</View>
				)}
				{review.keyedScopes.length > 0 && (
					<View style={[authRequestStyles.permissionRow, styles.notice]} testID="DispatchEnrollmentKeys">
						<Info size={16} />
						<TextSmM style={authRequestStyles.path}>{t('auth.dispatchKeys')}</TextSmM>
					</View>
				)}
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
