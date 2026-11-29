const crypto = require('crypto');
const { promisify } = require('util');

const scrypt = promisify(crypto.scrypt);
const passwordOptions = { N: 16384, r: 8, p: 1 };

async function hashPassword(password) {
	const salt = crypto.randomBytes(16);
	const derivedKey = await scrypt(password, salt, 64, passwordOptions);
	return `scrypt:${salt.toString('hex')}:${derivedKey.toString('hex')}`;
}

async function verifyPassword(password, storedHash) {
	const [, saltHex, keyHex] = storedHash.split(':');
	if (!saltHex || !keyHex) return false;
	const derivedKey = await scrypt(password, Buffer.from(saltHex, 'hex'), 64, passwordOptions);
	return crypto.timingSafeEqual(derivedKey, Buffer.from(keyHex, 'hex'));
}

function createSessionToken() {
	return crypto.randomBytes(32).toString('hex');
}

function hashSessionToken(token) {
	return crypto.createHash('sha256').update(token).digest('hex');
}

module.exports = { hashPassword, verifyPassword, createSessionToken, hashSessionToken };
