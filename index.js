require('dotenv').config();
const fs = require('fs');
const axios = require('axios');
const express = require('express');
const cookieParser = require('cookie-parser');
const csrf = require('csurf');
const rateLimit = require('express-rate-limit');
const path = require('path');
const { PublicKey } = require('@solana/web3.js');
const {
	initializeDatabase, createUser, getUserByEmail, createSession,
	getUserBySession, deleteSession, getConfig, setConfigEnabled, saveConfig, listTrades, getAnalytics, countUsers,
	updateWalletSelection, listActiveWallets
} = require('./db');
const {
	hashPassword, verifyPassword, createSessionToken, hashSessionToken
} = require('./auth');
const { importWallet, listWallets, syncWalletBalances, requestDevnetAirdrop } = require('./walletManager');
const { getQuote, executeSwap } = require('./trader');
const { startScheduler, stopScheduler, isSchedulerRunning, getSchedulerStats } = require('./scheduler');

const app = express();
const port = process.env.PORT || 3000;
const publicDir = path.join(__dirname, 'public');

// Determine network from RPC URL
const rpcUrl = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
const getNetworkName = () => {
	if (rpcUrl.includes('mainnet-beta')) return 'mainnet';
	if (rpcUrl.includes('devnet')) return 'devnet';
	if (rpcUrl.includes('testnet')) return 'testnet';
	return 'unknown';
};
const NETWORK = getNetworkName();
const IS_MAINNET = NETWORK === 'mainnet';
const tokenMetadataCache = new Map();

axios.defaults.timeout = 5000;
app.use(express.json());
app.use(cookieParser());
app.use(csrf({ cookie: true }));
app.use(express.static(publicDir));
app.get('/', (request, response, next) => {
	try {
		const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
		const csrfToken = request.csrfToken();
		response.send(html.replace('<meta name="csrf-token" content="">', `<meta name="csrf-token" content="${csrfToken}">`));
	} catch (error) {
		next(error);
	}
});

app.get('/api/csrf-token', (request, response) => response.json({ csrfToken: request.csrfToken() }));

const swapLimiter = rateLimit({
	windowMs: 60000,
	max: 10,
	keyGenerator: (request) => String(request.user.id),
	message: { error: 'Too many swap requests. Wait before trying again.' }
});

const auditLog = (userId, action, details) => {
	console.log(`[AUDIT] User ${userId} - ${action}:`, JSON.stringify(details));
};

function loadWalletsFromFile() {
	const walletFile = path.join(__dirname, 'wallets.json');
	if (!fs.existsSync(walletFile)) return [];
	const walletsData = JSON.parse(fs.readFileSync(walletFile, 'utf8'));
	if (!Array.isArray(walletsData.wallets)) throw new Error('wallets.json must contain a wallets array.');
	return walletsData.wallets;
}

function initializeWallets() {
	const wallets = loadWalletsFromFile();
	if (!wallets.length) return;
	const operatorEmail = (process.env.OPERATOR_EMAIL || '').toLowerCase();
	const operator = getUserByEmail(operatorEmail);
	if (!operator) {
		console.warn(`Approved operator ${operatorEmail} does not exist yet. Skipping wallets.json import; restart after creating the account.`);
		return;
	}
	for (const wallet of wallets) {
		try {
			const imported = importWallet(operator.id, wallet.secretKey);
			console.log(imported ? `Imported wallet ${wallet.id || imported.id}${wallet.name ? ` (${wallet.name})` : ''}` : `Skipped existing wallet ${wallet.id || wallet.name || ''}`);
		} catch (error) {
			console.error(`Failed to import wallet ${wallet.id || wallet.name || 'unknown'}:`, error.message);
		}
	}
}

function getApprovedOperatorEmails() {
	const configuredEmails = [process.env.OPERATOR_EMAIL, process.env.OPERATOR_EMAIL_2]
		.filter(Boolean)
		.map((email) => email.trim().toLowerCase());
	const placeholderValues = new Set(['your-email@example.com', 'example@example.com', 'example.com']);
	return configuredEmails.filter((email) => !placeholderValues.has(email));
}

function setSessionCookie(response, token) {
	const secure = process.env.NODE_ENV === 'production';
	const cookieParts = [
		`session=${token}`,
		'HttpOnly',
		'Path=/',
		'Max-Age=604800',
		'SameSite=Lax'
	];
	if (secure) cookieParts.push('Secure');
	response.setHeader('Set-Cookie', cookieParts.join('; '));
}

function getSessionToken(request) {
	const cookies = request.headers.cookie || '';
	return cookies.split(';').map((cookie) => cookie.trim().split('='))
		.find(([name]) => name === 'session')?.[1];
}

function requireUser(request, response, next) {
	const token = getSessionToken(request);
	const user = token && getUserBySession(hashSessionToken(token));
	if (!user) {
		response.status(401).json({ error: 'Please sign in.' });
		return;
	}
	const approvedEmails = getApprovedOperatorEmails();
	const fallbackOperatorAccess = approvedEmails.length === 0 && user.id <= 2;
	if ((approvedEmails.length && !approvedEmails.includes(user.email.toLowerCase())) && !fallbackOperatorAccess) {
		response.status(403).json({ error: 'You are not an approved operator.' });
		return;
	}
	request.user = user;
	next();
}

function isSolanaAddress(value) {
	try {
		new PublicKey(value);
		return true;
	} catch {
		return false;
	}
}

function readMetadataString(data, offset) {
	if (offset + 4 > data.length) return { value: null, offset: data.length };
	const length = data.readUInt32LE(offset);
	const start = offset + 4;
	const end = Math.min(start + length, data.length);
	return { value: data.subarray(start, end).toString('utf8').replace(/\0/g, '').trim() || null, offset: end };
}

async function fetchMetaplexMetadata(mintAddress) {
	const metadataProgram = new PublicKey('metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s');
	const mint = new PublicKey(mintAddress);
	const [metadataAddress] = PublicKey.findProgramAddressSync(
		[Buffer.from('metadata'), metadataProgram.toBuffer(), mint.toBuffer()],
		metadataProgram
	);
	const response = await axios.post(rpcUrl, {
		jsonrpc: '2.0', id: 1, method: 'getAccountInfo',
		params: [metadataAddress.toBase58(), { encoding: 'base64' }]
	});
	const encoded = response.data?.result?.value?.data?.[0];
	if (!encoded) return {};
	const data = Buffer.from(encoded, 'base64');
	let offset = 65;
	const name = readMetadataString(data, offset); offset = name.offset;
	const symbol = readMetadataString(data, offset);
	return { name: name.value, symbol: symbol.value };
}

async function fetchMarketMetadata(mintAddress) {
	const response = await axios.get(`https://api.dexscreener.com/latest/dex/tokens/${mintAddress}`);
	const pair = response.data?.pairs?.find((item) => item.chainId === 'solana');
	return {
		name: pair?.baseToken?.name || null,
		symbol: pair?.baseToken?.symbol || null
	};
}

async function fetchTokenInfo(mintAddress) {
	const response = await axios.post(rpcUrl, {
		jsonrpc: '2.0',
		id: 1,
		method: 'getAccountInfo',
		params: [mintAddress, { encoding: 'jsonParsed' }]
	});
	const parsed = response.data?.result?.value?.data?.parsed;
	if (!parsed || parsed.type !== 'mint') throw new Error('That address is not a valid SPL token mint on this network.');
	const info = parsed.info;
	const token = {
		address: mintAddress,
		decimals: info.decimals,
		supply: info.supply,
		mintAuthority: info.mintAuthority,
		freezeAuthority: info.freezeAuthority,
		name: null,
		symbol: null
	};
	if (rpcUrl.includes('helius')) {
		try {
			const assetResponse = await axios.post(rpcUrl, {
				jsonrpc: '2.0', id: 1, method: 'getAsset', params: { id: mintAddress }
			});
			const content = assetResponse.data?.result?.content;
			token.name = content?.metadata?.name || null;
			token.symbol = content?.metadata?.symbol || null;
		} catch {
			// Basic mint information remains useful when metadata is unavailable.
		}
	}
	if (!token.name || !token.symbol) {
		try {
			const metadata = await fetchMetaplexMetadata(mintAddress);
			token.name ||= metadata.name;
			token.symbol ||= metadata.symbol;
		} catch {
			// Some tokens do not publish Metaplex metadata.
		}
	}
	if (!token.symbol) {
		try {
			const marketMetadata = await fetchMarketMetadata(mintAddress);
			token.name ||= marketMetadata.name;
			token.symbol ||= marketMetadata.symbol;
		} catch {
			// The token may not have a listed market yet.
		}
	}
	return token;
}

async function fetchTokenInfoCached(mintAddress, ttlSeconds = 3600) {
	const cached = tokenMetadataCache.get(mintAddress);
	if (cached && Date.now() - cached.timestamp < ttlSeconds * 1000) return cached.data;
	const data = await fetchTokenInfo(mintAddress);
	tokenMetadataCache.set(mintAddress, { data, timestamp: Date.now() });
	return data;
}

app.post('/api/auth/register', async (request, response) => {
	const email = String(request.body?.email || '').trim().toLowerCase();
	const password = String(request.body?.password || '');
	if (!/^\S+@\S+\.\S+$/.test(email) || password.length < 12) {
		response.status(400).json({ error: 'Use a valid email and a password of at least 12 characters.' });
		return;
	}
	const approvedEmails = getApprovedOperatorEmails();
	const fallbackOperatorsAllowed = approvedEmails.length === 0 && countUsers() < 2;
	if ((approvedEmails.length && !approvedEmails.includes(email)) && !fallbackOperatorsAllowed) {
		response.status(403).json({ error: 'You are not an approved operator.' });
		return;
	}
	if (getUserByEmail(email)) {
		response.status(409).json({ error: 'An account with that email already exists.' });
		return;
	}
	try {
		const user = createUser(email, await hashPassword(password));
		const token = createSessionToken();
		createSession(hashSessionToken(token), user.id, new Date(Date.now() + 604800000).toISOString());
		setSessionCookie(response, token);
		response.status(201).json({ user });
	} catch {
		response.status(500).json({ error: 'Could not create the account.' });
	}
});

app.post('/api/auth/login', async (request, response) => {
	const email = String(request.body?.email || '').trim().toLowerCase();
	const user = getUserByEmail(email);
	if (!user || !(await verifyPassword(String(request.body?.password || ''), user.password_hash))) {
		response.status(401).json({ error: 'Email or password is incorrect.' });
		return;
	}
	const token = createSessionToken();
	createSession(hashSessionToken(token), user.id, new Date(Date.now() + 604800000).toISOString());
	setSessionCookie(response, token);
	response.json({ user: { id: user.id, email: user.email } });
});

app.post('/api/auth/logout', (request, response) => {
	const token = getSessionToken(request);
	if (token) deleteSession(hashSessionToken(token));
	const secure = process.env.NODE_ENV === 'production';
	const cookieParts = [
		'session=',
		'HttpOnly',
		'Path=/',
		'Max-Age=0',
		'SameSite=Lax'
	];
	if (secure) cookieParts.push('Secure');
	response.setHeader('Set-Cookie', cookieParts.join('; '));
	response.json({ ok: true });
});

app.get('/api/me', requireUser, (request, response) => response.json({ user: request.user }));

app.get('/api/config', requireUser, async (request, response) => {
	try {
		response.json(getConfig(request.user.id));
	} catch (error) {
		response.status(500).json({ error: error.message });
	}
});

app.get('/api/token/:mint', requireUser, async (request, response) => {
	if (!isSolanaAddress(request.params.mint)) {
		response.status(400).json({ error: 'Enter a valid Solana mint address.' });
		return;
	}
	try {
		response.json(await fetchTokenInfoCached(new PublicKey(request.params.mint).toBase58()));
	} catch (error) {
		response.status(502).json({ error: error.response?.data?.error?.message || error.message });
	}
});

app.post('/api/config', requireUser, async (request, response) => {
	const {
		tokenMint, enabled = false,
		tradeFrequencySeconds = 300, maxAmountLamports = 500000000, tradeSizeLamports = 300000000
	} = request.body || {};

	if (!tokenMint || !isSolanaAddress(tokenMint)) {
		response.status(400).json({ error: 'Enter a valid Solana token mint address.' });
		return;
	}

	try {
		if (!Number.isInteger(Number(tradeFrequencySeconds)) || Number(tradeFrequencySeconds) < 10) {
			response.status(400).json({ error: 'Trade frequency must be at least 10 seconds.' });
			return;
		}
		// Min is locked at 0.3 SOL (300000000 lamports)
		const MIN_LAMPORTS = 300000000;
		if (Number(maxAmountLamports) < MIN_LAMPORTS || Number(tradeSizeLamports) < MIN_LAMPORTS || Number(tradeSizeLamports) > Number(maxAmountLamports)) {
			response.status(400).json({ error: `Max and trade size must be >= 0.3 SOL (300000000 lamports), and trade size must be between min and max.` });
			return;
		}
		response.json(saveConfig(request.user.id, {
			tokenMint, enabled, tradeFrequencySeconds: Number(tradeFrequencySeconds),
			minAmountLamports: MIN_LAMPORTS, 
			maxAmountLamports: Number(maxAmountLamports), 
			tradeSizeLamports: Number(tradeSizeLamports),
			network: NETWORK
		}));
	} catch (error) {
		response.status(500).json({ error: error.message });
	}
});

app.get('/api/wallets', requireUser, (_request, response) => {
	response.json({ wallets: listWallets(_request.user.id) });
});

app.post('/api/wallets/selection', requireUser, (request, response) => {
	const selections = request.body?.wallets;
	if (!Array.isArray(selections)) {
		response.status(400).json({ error: 'Wallet selection must be an array.' });
		return;
	}
	updateWalletSelection(request.user.id, selections.map((selection) => ({
		id: Number(selection.id),
		active: selection.active === true
	})));
	response.json({ wallets: listWallets(request.user.id), activeWallets: listActiveWallets(request.user.id) });
});

app.post('/api/wallets/import', requireUser, (request, response) => {
	try {
		response.status(201).json(importWallet(request.user.id, request.body?.secretKey));
	} catch (error) {
		response.status(400).json({ error: error.message });
	}
});

app.post('/api/wallets/sync', requireUser, async (request, response) => {
	try {
		response.json({ wallets: await syncWalletBalances(request.user.id) });
	} catch (error) {
		response.status(502).json({ error: error.message });
	}
});

app.post('/api/wallets/:walletId/airdrop', requireUser, async (request, response) => {
	if (IS_MAINNET) {
		response.status(403).json({ error: '❌ Airdrop is not available on mainnet. Fund wallets manually via transfer.' });
		return;
	}
	try {
		response.json(await requestDevnetAirdrop(request.user.id, Number(request.params.walletId), request.body?.sol));
	} catch (error) {
		response.status(502).json({ error: error.message });
	}
});

app.get('/api/trades', requireUser, (request, response) => {
	response.json({ trades: listTrades(request.user.id, request.query.limit) });
});

app.get('/api/analytics', requireUser, (request, response) => {
	response.json(getAnalytics(request.user.id));
});

app.post('/api/trades/quote', requireUser, async (request, response) => {
	const { inputMint, outputMint, amount, slippageBps = 100 } = request.body || {};
	if (!isSolanaAddress(inputMint) || !isSolanaAddress(outputMint) || !amount || Number(amount) <= 0) {
		response.status(400).json({ error: 'Provide valid token addresses and a positive base-unit amount.' });
		return;
	}
	try {
		response.json(await getQuote({ inputMint, outputMint, amount, slippageBps }));
	} catch (error) {
		response.status(502).json({ error: error.response?.data?.error || error.message });
	}
});

app.post('/api/trades/swap', requireUser, swapLimiter, async (request, response) => {
	const { walletId, inputMint, outputMint, amount, slippageBps = 100 } = request.body || {};
	if (!walletId || !isSolanaAddress(inputMint) || !isSolanaAddress(outputMint) || !amount || Number(amount) <= 0) {
		response.status(400).json({ error: 'Provide a wallet, valid token addresses, and a positive base-unit amount.' });
		return;
	}

	if (IS_MAINNET && process.env.TRADING_ENABLED?.toLowerCase() !== 'true') {
		response.status(403).json({ 
			error: '⚠️ Trading is disabled on mainnet. Set TRADING_ENABLED=true in .env only after full testing with real SOL.' 
		});
		return;
	}

	auditLog(request.user.id, 'swap_requested', { walletId, inputMint, outputMint, amount, slippageBps });
	try {
		const result = await executeSwap({ userId: request.user.id, walletId, inputMint, outputMint, amount, slippageBps });
		auditLog(request.user.id, 'swap_completed', { tradeId: result.tradeId, txSignature: result?.signature || null });
		response.json(result);
	} catch (error) {
		auditLog(request.user.id, 'swap_failed', { error: error.message });
		console.error(`Swap failed for user ${request.user.id}:`, error);
		response.status(502).json({
			error: 'Swap failed. Check wallet balance and try again.',
			tradeId: error.tradeId || null
		});
	}
});

app.post('/api/automation', requireUser, (request, response) => {
	const config = getConfig(request.user.id);
	if (!config.token_mint) {
		response.status(400).json({ error: 'Save a token before enabling automation.' });
		return;
	}

	if (IS_MAINNET && process.env.TRADING_ENABLED?.toLowerCase() !== 'true') {
		response.status(403).json({ 
			error: '⚠️ Automation cannot be enabled on mainnet without TRADING_ENABLED=true in .env' 
		});
		return;
	}

	response.json(saveConfig(request.user.id, {
		tokenMint: config.token_mint,
		enabled: request.body?.enabled === true,
		network: NETWORK
	}));
});

app.get('/api/status', requireUser, (request, response) => {
	const networkWarning = IS_MAINNET ? '⚠️ MAINNET - REAL SOL AT RISK' : null;
	const tradingEnabled = process.env.TRADING_ENABLED?.toLowerCase() === 'true';
	
	response.json({ 
		network: NETWORK,
		networkWarning,
		tradingEnabled,
		schedulerRunning: isSchedulerRunning(), 
		config: getConfig(request.user.id)
	});
});

app.post('/api/start', requireUser, (request, response) => {
	const config = getConfig(request.user.id);
	if (!config.token_mint) {
		response.status(400).json({ error: 'Configure a token before starting.' });
		return;
	}

	const activeWallets = listActiveWallets(request.user.id);
	if (!activeWallets.length) {
		response.status(400).json({ error: 'Select at least one wallet before starting.' });
		return;
	}

	if (IS_MAINNET && process.env.TRADING_ENABLED?.toLowerCase() !== 'true') {
		response.status(403).json({ 
			error: '❌ Cannot start scheduler on mainnet. Set TRADING_ENABLED=true in .env only after verification.' 
		});
		return;
	}

	try {
		setConfigEnabled(request.user.id, true);
		startScheduler(async (config) => {
			const action = process.env.TRADING_ENABLED?.toLowerCase() === 'true' ? 'LIVE' : 'DRY-RUN';
			console.log(`[${NETWORK.toUpperCase()}] ${action} tick for ${config.email} (${config.token_mint})`);
			// Actual trading happens in scheduler.js.
		});
	} catch (error) {
		setConfigEnabled(request.user.id, false);
		response.status(500).json({ error: `Could not start scheduler: ${error.message}` });
		return;
	}
	response.json({
		running: true,
		network: NETWORK,
		message: 'Scheduler started. Trades will execute automatically on each interval.'
	});
});

app.get('/api/scheduler/stats', requireUser, (_request, response) => {
	response.json(getSchedulerStats());
});

app.post('/api/stop', requireUser, async (request, response) => {
	await stopScheduler();
	response.json({ running: false });
});

app.use((error, _request, response, next) => {
	if (error.code === 'EBADCSRFTOKEN') {
		response.status(403).json({ error: 'Invalid CSRF token. Refresh the page and try again.' });
		return;
	}
	next(error);
});

initializeDatabase()
	.then(() => {
		initializeWallets();
		app.listen(port, () => {
			const networkLabel = IS_MAINNET ? '🔴 MAINNET' : '🟡 DEVNET';
			const tradingStatus = process.env.TRADING_ENABLED?.toLowerCase() === 'true' ? '✅ TRADING ENABLED' : '🔒 TRADING DISABLED';
			console.log(`\n${networkLabel} Volume Bot Dashboard running at http://localhost:${port}`);
			console.log(`Trading Status: ${tradingStatus}\n`);
		});
	})
	.catch((error) => {
		console.error('Unable to initialize database:', error.message);
		process.exitCode = 1;
	});