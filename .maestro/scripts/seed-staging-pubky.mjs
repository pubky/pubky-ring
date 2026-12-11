#!/usr/bin/env node
/**
 * Seeds a fresh staging Pubky account via `@synonymdev/pubky` for Maestro E2E runs.
 *
 * Modelled on pubky-app's `cypress/plugins/seed.ts`: requests a staging signup token
 * (or reuses `INVITE_CODE`), generates a random keypair, signs it up on the staging
 * homeserver, verifies PKDNS resolution, and prints `{ pubky, secretKey }` as JSON on
 * stdout. Diagnostic output goes to stderr and never includes secrets or tokens.
 */

import { Buffer } from 'node:buffer';
import { Keypair, Pubky, PublicKey } from '@synonymdev/pubky';

const DEFAULT_INVITE_URL = 'https://admin.homeserver.staging.pubky.app/generate_signup_token';
const DEFAULT_STAGING_HOMESERVER = 'ufibwbmed6jeq9k4p583go95wofakh9fwpp4k734trq79pd9u1uy';
const PKDNS_VERIFY_ATTEMPTS = 6;
const PKDNS_VERIFY_DELAY_MS = 500;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const errorMessage = error => {
	if (error instanceof Error) {
		return `${error.name}: ${error.message}`;
	}
	return String(error);
};

const fetchSignupToken = async () => {
	const existingInviteCode = (process.env.INVITE_CODE || '').trim();
	if (existingInviteCode) {
		return existingInviteCode;
	}

	const adminPassword = (process.env.HOMESERVER_ADMIN_PASSWORD || '').trim();
	if (!adminPassword) {
		throw new Error('HOMESERVER_ADMIN_PASSWORD or INVITE_CODE is required');
	}

	const inviteUrl = (process.env.HOMESERVER_INVITE_URL || '').trim() || DEFAULT_INVITE_URL;
	const response = await fetch(inviteUrl, {
		headers: {
			'X-Admin-Password': adminPassword,
			'Content-Type': 'application/json',
		},
	});
	if (!response.ok) {
		throw new Error(`Signup token request to ${inviteUrl} returned HTTP ${response.status}`);
	}

	const token = (await response.text()).trim();
	if (!token) {
		throw new Error(`Empty signup token returned from ${inviteUrl}`);
	}
	return token;
};

const waitForPkdns = async (pubky, publicKey, expectedHomeserver) => {
	for (let attempt = 1; attempt <= PKDNS_VERIFY_ATTEMPTS; attempt += 1) {
		const resolved = await pubky.getHomeserverOf(publicKey).catch(() => null);
		if (resolved && resolved.z32() === expectedHomeserver) {
			return;
		}
		if (attempt < PKDNS_VERIFY_ATTEMPTS) {
			await sleep(PKDNS_VERIFY_DELAY_MS);
		}
	}
	throw new Error(`Timed out waiting for PKDNS record of ${publicKey.z32()} to resolve`);
};

const main = async () => {
	const startedAt = Date.now();
	const stagingHomeserver =
		(process.env.STAGING_HOMESERVER || '').trim() || DEFAULT_STAGING_HOMESERVER;
	const homeserver = PublicKey.from(stagingHomeserver);
	const signupToken = await fetchSignupToken();

	const keypair = Keypair.random();
	const pubky = new Pubky();
	await pubky.signer(keypair).signup(homeserver, signupToken);
	await waitForPkdns(pubky, keypair.publicKey, stagingHomeserver);

	const publicKey = keypair.publicKey.z32();
	const secretKey = Buffer.from(keypair.secret()).toString('hex');

	process.stderr.write(
		`[seed] signed up ${publicKey} on staging (${Date.now() - startedAt}ms)\n`,
	);
	process.stdout.write(`${JSON.stringify({ pubky: publicKey, secretKey })}\n`);
};

main().catch(error => {
	process.stderr.write(`[seed] failed: ${errorMessage(error)}\n`);
	process.exit(1);
});
