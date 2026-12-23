import type { UnknownAction } from '@reduxjs/toolkit';
import { isProcessing } from '../src/store/selectors/pubkySelectors';
import reducer, { addProcessing, removeProcessing } from '../src/store/slices/pubkysSlice';
import type { RootState } from '../src/types';

jest.mock('immer', () => jest.requireActual('../node_modules/immer/dist/cjs/index.js'));
jest.mock('../src/utils/pubky.ts', () => ({ truncateStr: (value: string) => value }));

const pubky = 'pk';
const after = (...actions: UnknownAction[]): boolean =>
	isProcessing(
		{ pubky: actions.reduce<ReturnType<typeof reducer> | undefined>(reducer, undefined) } as RootState,
		pubky,
	);

it('shows a pubky as busy until the last of the actions on it ends', () => {
	const [start, end] = [addProcessing({ pubky }), removeProcessing({ pubky })];
	expect(after(start, start)).toBe(true);
	expect(after(start, start, end)).toBe(true);
	expect(after(start, start, end, end)).toBe(false);
	// One that was started before Ring was wiped ends nothing.
	expect(after(end, start)).toBe(true);
	expect(after(end, start, end)).toBe(false);
});
