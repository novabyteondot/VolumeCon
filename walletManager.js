const crypto = require('crypto');
const bs58Module = require('bs58');
const bs58 = bs58Module.default || bs58Module;
const { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey } = require('@solana/web3.js');
const { insertWallet, listWallets, getWallet, getWalletByPublicKey, updateWalletBalance } = require('./db');

const rpcUrl = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
const connection = new Connection(rpcUrl, 'confirmed');
const RPC_TIMEOUT = 10000;
let isValidNetwork = false;
try {
	const parsedUrl = new URL(rpcUrl);
	const hostname = parsedUrl.hostname.toLowerCase();
	const isKnownSolanaHost = ['mainnet', 'devnet', 'testnet', 'solana', 'localhost', '127.0.0.1'].some((segment) => hostname.includes(segment));
	const isHeliusHost = hostname.endsWith('helius-rpc.com');
	isValidNetwork = ['http:', 'https:'].includes(parsedUrl.protocol) && Boolean(hostname) && (isKnownSolanaHost || isHeliusHost);
} catch {
	isValidNetwork = false;
}
if (!isValidNetwork) throw new Error('RPC URL must be a valid Solana network endpoint.');

function encryptionKey() {
	if (!process.env.WALLET_ENCRYPTION_KEY) {
		throw new Error('WALLET_ENCRYPTION_KEY must be set before creating custodial wallets.');
	}
	return crypto.scryptSync(process.env.WALLET_ENCRYPTION_KEY, Buffer.from('pump-bot-wallet', 'utf8'), 32, {
		N: 16384,
		r: 8,
		p: 1
	});
}

function legacyEncryptionKey() {
	if (!process.env.WALLET_ENCRYPTION_KEY) {
		throw new Error('WALLET_ENCRYPTION_KEY must be set before creating custodial wallets.');
	}
	return crypto.createHash('sha256').update(process.env.WALLET_ENCRYPTION_KEY).digest();
}

function encryptSecretKey(secretKey) {
	const iv = crypto.randomBytes(12);
	const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
	const ciphertext = Buffer.concat([cipher.update(Buffer.from(secretKey)), cipher.final()]);
	return [iv, cipher.getAuthTag(), ciphertext].map((part) => part.toString('base64')).join('.');
}

function decryptSecretKey(value) {
	try {
		const parts = value.split('.');
		if (parts.length !== 3) throw new Error('Invalid encryption format');
		const [ivBase64, tagBase64, ciphertextBase64] = parts;
		const decrypt = (key) => {
			const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivBase64, 'base64'));
			decipher.setAuthTag(Buffer.from(tagBase64, 'base64'));
			return Buffer.concat([
				decipher.update(Buffer.from(ciphertextBase64, 'base64')),
				decipher.final()
			]);
		};
		try {
			return decrypt(encryptionKey());
		} catch {
			return decrypt(legacyEncryptionKey());
		}
	} catch (error) {
		throw new Error(`Failed to decrypt wallet secret: ${error.message}`);
	}
}

function importWallet(userId, secretKeyInput) {
	const secretKey = parseSecretKey(secretKeyInput);
	let keypair;
	try {
		keypair = Keypair.fromSecretKey(secretKey);
	} catch (error) {
		throw new Error(`Invalid keypair: ${error.message}`);
	}
	const publicKey = keypair.publicKey.toBase58();
	if (getWalletByPublicKey(userId, publicKey)) throw new Error('This wallet is already imported.');
	const wallet = insertWallet(userId, publicKey, encryptSecretKey(keypair.secretKey));
	return { id: wallet.id, publicKey: wallet.public_key, createdAt: wallet.created_at };
}

function parseSecretKey(input) {
	if (typeof input === 'string' && input.trim().startsWith('[')) {
		try {
			input = JSON.parse(input);
		} catch {
			throw new Error('The JSON secret key could not be parsed.');
		}
	}
	if (Array.isArray(input)) {
		if (input.length !== 64 || input.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) {
			throw new Error('JSON secret keys must contain exactly 64 byte values (0-255).');
		}
		return Uint8Array.from(input);
	}
	if (typeof input !== 'string' || !input.trim()) throw new Error('Provide a base58 secret key or 64-byte JSON array.');
	try {
		const decoded = bs58.decode(input.trim());
		if (decoded.length === 64) return decoded;
		throw new Error(`Secret key must be exactly 64 bytes, got ${decoded.length}`);
	} catch (error) {
		throw new Error(`Invalid base58 secret key: ${error.message}`);
	}
}

async function syncWalletBalances(userId) {
	const wallets = listWallets(userId);
	if (!wallets.length) return [];

	try {
		const publicKeys = wallets.map((wallet) => new PublicKey(wallet.public_key));
		const accountsInfo = await timeoutPromise(
			connection.getMultipleAccountsInfo(publicKeys),
			RPC_TIMEOUT,
			'Failed to fetch wallet balances (RPC timeout)'
		);
		return wallets.map((wallet, index) => {
			const balance = accountsInfo[index]?.lamports ?? 0;
			updateWalletBalance(userId, wallet.id, balance);
			return { ...wallet, balance_lamports: balance };
		});
	} catch (error) {
		console.error(`[WalletManager] Failed to sync balances for user ${userId}:`, error.message);
		throw error;
	}
}

async function requestDevnetAirdrop(userId, walletId, sol = 1) {
	const amount = Number(sol);
	if (!Number.isFinite(amount) || amount < 0.1 || amount > 2) throw new Error('Devnet faucet requests are limited to 0.1 - 2 SOL.');
	const wallet = getWallet(userId, walletId);
	if (!wallet) throw new Error('Wallet not found.');
	const lamports = Math.round(amount * LAMPORTS_PER_SOL);
	try {
		const signature = await timeoutPromise(
			connection.requestAirdrop(new PublicKey(wallet.public_key), lamports),
			RPC_TIMEOUT,
			'Airdrop request timeout'
		);
		await timeoutPromise(
			connection.confirmTransaction(signature, 'confirmed'),
			RPC_TIMEOUT * 2,
			'Airdrop confirmation timeout'
		);
		return { signature, amount, wallets: await syncWalletBalances(userId) };
	} catch (error) {
		console.error(`[WalletManager] Airdrop failed for wallet ${walletId}:`, error.message);
		throw error;
	}
}

function getWalletKeypair(userId, walletId) {
	const wallet = getWallet(userId, walletId);
	if (!wallet) throw new Error('Wallet not found.');
	if (!wallet.active) throw new Error('This wallet is not selected for trading.');
	let secretKey;
	try {
		secretKey = decryptSecretKey(wallet.secret_key_ciphertext);
	} catch (error) {
		throw new Error(`Failed to decrypt wallet: ${error.message}`);
	}
	try {
		return Keypair.fromSecretKey(Buffer.from(secretKey));
	} catch (error) {
		throw new Error(`Invalid wallet keypair: ${error.message}`);
	}
}

async function getWalletBalance(publicKeyString) {
	let publicKey;
	try {
		publicKey = new PublicKey(publicKeyString);
	} catch {
		throw new Error('Invalid wallet public key.');
	}
	try {
		const balance = await timeoutPromise(
			connection.getBalance(publicKey),
			RPC_TIMEOUT,
			'Failed to fetch wallet balance (RPC timeout)'
		);
		return BigInt(balance);
	} catch (error) {
		throw new Error(`Failed to fetch wallet balance: ${error.message}`);
	}
}

function timeoutPromise(promise, ms, timeoutMessage) {
	return Promise.race([
		promise,
		new Promise((_, reject) => setTimeout(() => reject(new Error(timeoutMessage)), ms))
	]);
}

module.exports = { importWallet, listWallets, syncWalletBalances, requestDevnetAirdrop, getWalletKeypair, getWalletBalance };
