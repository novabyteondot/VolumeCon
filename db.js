const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const database = new DatabaseSync(path.join(__dirname, 'pump-bot.sqlite'));

function initializeDatabase() {
	const configColumns = database.prepare('PRAGMA table_info(bot_config)').all();
	if (configColumns.length && !configColumns.some((column) => column.name === 'user_id')) {
		database.exec('ALTER TABLE bot_config RENAME TO bot_config_legacy');
	}

	database.exec(`
		CREATE TABLE IF NOT EXISTS users (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			email TEXT NOT NULL UNIQUE,
			password_hash TEXT NOT NULL,
			created_at TEXT NOT NULL DEFAULT (datetime('now'))
		);
		CREATE TABLE IF NOT EXISTS sessions (
			token_hash TEXT PRIMARY KEY,
			user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			expires_at TEXT NOT NULL
		);
		CREATE TABLE IF NOT EXISTS bot_config (
			user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
			token_mint TEXT,
			wallet_address TEXT,
			enabled INTEGER NOT NULL DEFAULT 0,
			updated_at TEXT NOT NULL DEFAULT (datetime('now'))
		);
		CREATE TABLE IF NOT EXISTS wallets (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			public_key TEXT NOT NULL,
			secret_key_ciphertext TEXT NOT NULL,
			active INTEGER NOT NULL DEFAULT 1,
			created_at TEXT NOT NULL DEFAULT (datetime('now')),
			UNIQUE (user_id, public_key)
		);
		CREATE TABLE IF NOT EXISTS trades (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
			wallet_id INTEGER REFERENCES wallets(id),
			input_mint TEXT NOT NULL,
			output_mint TEXT NOT NULL,
			input_amount TEXT NOT NULL,
			status TEXT NOT NULL,
			tx_signature TEXT,
			error TEXT,
			created_at TEXT NOT NULL DEFAULT (datetime('now'))
		);
	`);
	const configColumnsAfterCreate = database.prepare('PRAGMA table_info(bot_config)').all();
	const addColumn = (name, definition) => {
		if (!configColumnsAfterCreate.some((column) => column.name === name)) {
			database.exec(`ALTER TABLE bot_config ADD COLUMN ${name} ${definition}`);
		}
	};
	addColumn('trade_frequency_seconds', 'INTEGER NOT NULL DEFAULT 300');
	addColumn('min_amount_lamports', 'INTEGER NOT NULL DEFAULT 300000000');
	addColumn('max_amount_lamports', 'INTEGER NOT NULL DEFAULT 500000000');
	addColumn('trade_size_lamports', 'INTEGER NOT NULL DEFAULT 300000000');
	addColumn('network', "TEXT NOT NULL DEFAULT 'mainnet'");
	
	// Ensure min is always 0.3 SOL
	database.exec(`
		UPDATE bot_config
		SET min_amount_lamports = 300000000,
		    max_amount_lamports = CASE WHEN max_amount_lamports < 300000000 THEN 500000000 ELSE max_amount_lamports END,
		    trade_size_lamports = CASE WHEN trade_size_lamports < 300000000 OR trade_size_lamports > max_amount_lamports THEN 300000000 ELSE trade_size_lamports END;
	`);
	
	const walletColumns = database.prepare('PRAGMA table_info(wallets)').all();
	if (!walletColumns.some((column) => column.name === 'active')) {
		database.exec('ALTER TABLE wallets ADD COLUMN active INTEGER NOT NULL DEFAULT 1');
	}
	if (!walletColumns.some((column) => column.name === 'balance_lamports')) {
		database.exec('ALTER TABLE wallets ADD COLUMN balance_lamports INTEGER NOT NULL DEFAULT 0');
	}
	return Promise.resolve();
}

function createUser(email, passwordHash) {
	const result = database.prepare(
		'INSERT INTO users (email, password_hash) VALUES (?, ?)'
	).run(email, passwordHash);
	const userId = Number(result.lastInsertRowid);
	database.prepare('INSERT INTO bot_config (user_id) VALUES (?)').run(userId);
	return getUserById(userId);
}

function createUserAtomic(email, passwordHash) {
	const transaction = database.transaction(() => {
		const result = database.prepare(
			'INSERT INTO users (email, password_hash) VALUES (?, ?)'
		).run(email, passwordHash);
		const userId = Number(result.lastInsertRowid);
		database.prepare('INSERT INTO bot_config (user_id) VALUES (?)').run(userId);
		return userId;
	});
	return transaction();
}

function getUserByEmail(email) {
	return database.prepare('SELECT * FROM users WHERE email = ?').get(email);
}

function getUserById(id) {
	return database.prepare('SELECT id, email, created_at FROM users WHERE id = ?').get(id);
}

function countUsers() {
	return database.prepare('SELECT COUNT(*) AS count FROM users').get().count;
}

function createSession(tokenHash, userId, expiresAt) {
	database.prepare(
		'INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)'
	).run(tokenHash, userId, expiresAt);
}

function getUserBySession(tokenHash) {
	return database.prepare(
		`SELECT users.id, users.email, users.created_at
		 FROM sessions JOIN users ON users.id = sessions.user_id
		 WHERE sessions.token_hash = ? AND sessions.expires_at > datetime('now')`
	).get(tokenHash);
}

function deleteSession(tokenHash) {
	database.prepare('DELETE FROM sessions WHERE token_hash = ?').run(tokenHash);
}

function getConfig(userId) {
	return database.prepare('SELECT * FROM bot_config WHERE user_id = ?').get(userId);
}

function setConfigEnabled(userId, enabled) {
	database.prepare(
		`UPDATE bot_config SET enabled = ?, updated_at = datetime('now') WHERE user_id = ?`
	).run(enabled ? 1 : 0, userId);
	return getConfig(userId);
}

function saveConfig(userId, { tokenMint, enabled = false, tradeFrequencySeconds = 300, minAmountLamports = 300000000, maxAmountLamports = 500000000, tradeSizeLamports = 300000000, network = 'mainnet' }) {
	const MIN_LAMPORTS = 300000000;
	const tradeSizeValue = Number(tradeSizeLamports);
	if (!Number.isFinite(tradeSizeValue) || tradeSizeValue < 0 || tradeSizeValue > Number.MAX_SAFE_INTEGER) {
		throw new Error('Invalid trade size.');
	}
	// Force min to always be 0.3 SOL
	const finalMinAmount = MIN_LAMPORTS;
	const finalMaxAmount = Math.max(Number(maxAmountLamports), finalMinAmount);
	const finalTradeSize = Math.min(Math.max(Number(tradeSizeLamports), finalMinAmount), finalMaxAmount);
	
	database.prepare(
		`UPDATE bot_config
		 SET token_mint = ?, enabled = ?, trade_frequency_seconds = ?, min_amount_lamports = ?, max_amount_lamports = ?, trade_size_lamports = ?, network = ?, updated_at = datetime('now')
		 WHERE user_id = ?`
	).run(tokenMint, enabled ? 1 : 0, tradeFrequencySeconds, finalMinAmount, finalMaxAmount, finalTradeSize, network, userId);
	return getConfig(userId);
}

function insertWallet(userId, publicKey, secretKeyCiphertext) {
	const result = database.prepare(
		`INSERT INTO wallets (user_id, public_key, secret_key_ciphertext)
		 VALUES (?, ?, ?)`
	).run(userId, publicKey, secretKeyCiphertext);
	return getWallet(userId, Number(result.lastInsertRowid));
}

function listWallets(userId) {
	return database.prepare(
		`SELECT id, public_key, balance_lamports, active, created_at FROM wallets WHERE user_id = ? ORDER BY id`
	).all(userId);
}

function updateWalletSelection(userId, selections) {
	const update = database.prepare('UPDATE wallets SET active = ? WHERE user_id = ? AND id = ?');
	for (const selection of selections) {
		update.run(selection.active ? 1 : 0, userId, selection.id);
	}
}

function listActiveWallets(userId) {
	return database.prepare('SELECT id, public_key, balance_lamports FROM wallets WHERE user_id = ? AND active = 1 ORDER BY id').all(userId);
}

function updateWalletBalance(userId, walletId, balanceLamports) {
	database.prepare('UPDATE wallets SET balance_lamports = ? WHERE user_id = ? AND id = ?')
		.run(balanceLamports, userId, walletId);
}

function countWallets(userId) {
	return database.prepare('SELECT COUNT(*) AS count FROM wallets WHERE user_id = ?').get(userId).count;
}

function getWallet(userId, walletId) {
	return database.prepare(
		`SELECT * FROM wallets WHERE user_id = ? AND id = ?`
	).get(userId, walletId);
}

function getWalletByPublicKey(userId, publicKey) {
	return database.prepare(
		`SELECT * FROM wallets WHERE user_id = ? AND public_key = ?`
	).get(userId, publicKey);
}

function insertTrade(userId, trade) {
	const result = database.prepare(
		`INSERT INTO trades
		 (user_id, wallet_id, input_mint, output_mint, input_amount, status, tx_signature, error)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
	).run(userId, trade.walletId || null, trade.inputMint, trade.outputMint,
		trade.inputAmount, trade.status, trade.txSignature || null, trade.error || null);
	return Number(result.lastInsertRowid);
}

function updateTrade(tradeId, { status, txSignature = null, error = null } = {}) {
	const result = database.prepare(
		`UPDATE trades SET status = ?, tx_signature = ?, error = ? WHERE id = ?`
	).run(status, txSignature, error, tradeId);
	return result.changes > 0;
}

function listTrades(userId, limit = 25) {
	return database.prepare(
		`SELECT * FROM trades WHERE user_id = ? ORDER BY id DESC LIMIT ?`
	).all(userId, Math.min(Number(limit) || 25, 100));
}

function getAnalytics(userId) {
	return database.prepare(
		`SELECT
			(SELECT COUNT(*) FROM wallets WHERE user_id = ?) AS wallet_count,
			(SELECT COALESCE(SUM(balance_lamports), 0) FROM wallets WHERE user_id = ?) AS balance_lamports,
			(SELECT COUNT(*) FROM trades WHERE user_id = ?) AS trade_count,
			(SELECT COUNT(*) FROM trades WHERE user_id = ? AND status IN ('submitted', 'dry_run')) AS completed_trade_count,
			(SELECT COALESCE(SUM(CAST(input_amount AS INTEGER)), 0) FROM trades WHERE user_id = ? AND status IN ('submitted', 'dry_run')) AS volume_lamports,
			(SELECT MAX(created_at) FROM trades WHERE user_id = ?) AS last_trade_at`
	).get(userId, userId, userId, userId, userId, userId);
}

function listEnabledConfigs() {
	return database.prepare(
		`SELECT bot_config.*, users.email FROM bot_config
		 JOIN users ON users.id = bot_config.user_id
		 WHERE bot_config.enabled = 1`
	).all();
}

module.exports = {
	initializeDatabase,
	createUser,
	createUserAtomic,
	getUserByEmail,
	getUserById,
	countUsers,
	createSession,
	getUserBySession,
	deleteSession,
	getConfig,
	setConfigEnabled,
	saveConfig,
	insertWallet,
	listWallets,
	updateWalletSelection,
	listActiveWallets,
	getWallet,
	getWalletByPublicKey,
	updateWalletBalance,
	countWallets,
	insertTrade,
	updateTrade,
	listTrades,
	getAnalytics,
	listEnabledConfigs
};