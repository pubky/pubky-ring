import React, { type ReactElement } from 'react';
import { ScrollView, StyleSheet } from 'react-native';
import { TextBaseB } from '../theme/typography';
import { escapeGrantText } from '../utils/sessionDisplay';

const GrantClientId = ({ value, compact = false }: { value: string; compact?: boolean }): ReactElement => {
	const text = (
		<TextBaseB selectable={!compact} numberOfLines={1} ellipsizeMode="middle">
			{escapeGrantText(value)}
		</TextBaseB>
	);
	return compact ? (
		text
	) : (
		<ScrollView horizontal style={styles.scroll}>
			{text}
		</ScrollView>
	);
};

const styles = StyleSheet.create({ scroll: { flexGrow: 0 } });

export default GrantClientId;
