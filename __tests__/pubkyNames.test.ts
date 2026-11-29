import i18n from 'i18next';
import {
	getPubkyDisplayName,
	isDefaultPubkyName,
	nextDefaultPubkyName,
	nextExternalPubkyName,
} from '../src/utils/pubkyNames';

const named = (...names: Array<unknown>) =>
	Object.fromEntries(names.map((name, index) => [`key-${index}`, { name }]));

describe('pubky names', () => {
	it('picks the lowest default number no other pubky uses, Bitkit names included', () => {
		expect(nextDefaultPubkyName({})).toBe('pubky #1');
		// Gaps are filled; case, spaces and the Bitkit suffix do not make a name different.
		expect(nextDefaultPubkyName(named('pubky #1', ' PUBKY #2 ', 'pubky #3 (Bitkit)', 'pubky #5'))).toBe(
			'pubky #4',
		);
		// Names that only look similar, and malformed names, do not take a number.
		expect(nextDefaultPubkyName(named('my pubky #1', 'pubky #10', '', 1, null))).toBe('pubky #1');
		// The pubky being renamed does not block its own name.
		expect(nextDefaultPubkyName(named('pubky #1', 'pubky #2'), 'key-1')).toBe('pubky #2');
		expect(nextExternalPubkyName(named('pubky #1', 'pubky #3'))).toBe('pubky #2 (Bitkit)');
		// Only the exact form the allocator produces counts as a default name.
		expect(
			[' Pubky #2 ', 'pubky #10', 'pubky #09', 'pubky #0', 'pubky #2 (Bitkit)'].map(n =>
				isDefaultPubkyName(n),
			),
		).toEqual([true, true, false, false, false]);
		expect(isDefaultPubkyName('pubky #2 (Bitkit)', true)).toBe(true);
	});

	it('shows the stored name or the translated placeholder, while stored defaults stay "pubky #N"', async () => {
		expect(getPubkyDisplayName({ name: ' Work ' })).toBe('Work');
		for (const pubkyData of [{ name: '' }, { name: '  ' }, { name: 3 }, undefined]) {
			expect(getPubkyDisplayName(pubkyData)).toBe('pubky');
		}
		await i18n.init({
			lng: 'xx',
			resources: { xx: { translation: { emptyState: { placeholderName: 'clave' } } } },
			showSupportNotice: false,
		});
		// Only the shown placeholder follows the UI language; stored defaults and their detection do not.
		expect(getPubkyDisplayName({ name: '' })).toBe('clave');
		expect(nextDefaultPubkyName(named('pubky #1'))).toBe('pubky #2');
		expect(isDefaultPubkyName('pubky #1')).toBe(true);
		expect(isDefaultPubkyName('clave #1')).toBe(false);
	});
});
