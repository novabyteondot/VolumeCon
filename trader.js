const axios = require('axios');
const { Connection, VersionedTransaction } = require('@solana/web3.js');
const { insertTrade, updateTrade } = require('./db');
const { getWalletKeypair, getWalletBalance } = require('./walletManager');

const rpcUrl = process.env.SOLANA_RPC_URL || 'https://api.mainnet-beta.solana.com';
const connection = new Connection(rpcUrl, 'confirmed');
const jupiterBaseUrl = process.env.JUPITER_API_URL ||
	(rpcUrl.includes('mainnet-beta')
		? 'https://quote-api.jup.ag/v6'
		: 'https://lite-api.jup.ag/swap/v1');

const MAX_SLIPPAGE_BPS = 500;
const MIN_CONFIRMATION_TIMEOUT = 30000;
const MAX_COMPUTE_UNITS = 300000;
const MAX_PRIORITY_FEE_LAMPORTS = 5000;

async function getQuote({ inputMint, outputMint, amount, slippageBps = 100 }) {
	if (!Number.isInteger(Number(slippageBps)) || Number(slippageBps) < 0 || Number(slippageBps) > MAX_SLIPPAGE_BPS) {
		throw new Error(`Slippage ${slippageBps} bps exceeds maximum ${MAX_SLIPPAGE_BPS} bps`);
	}
	const response = await axios.get(`${jupiterBaseUrl}/quote`, {
		params: { inputMint, outputMint, amount, slippageBps },
		timeout: 5000
	});
	return response.data;
}

async function executeSwap({ userId, walletId, inputMint, outputMint, amount, slippageBps = 100 }) {
	if (!Number.isSafeInteger(Number(amount)) || Number(amount) <= 0) {
		throw new Error('Swap amount must be a positive integer in base units');
	}
	if (!Number.isInteger(Number(slippageBps)) || Number(slippageBps) < 0 || Number(slippageBps) > MAX_SLIPPAGE_BPS) {
		throw new Error(`Slippage ${slippageBps} bps exceeds maximum ${MAX_SLIPPAGE_BPS} bps`);
	}

	const trade = {
		walletId,
		inputMint,
		outputMint,
		inputAmount: String(amount),
		status: 'pending'
	};
	const tradeId = insertTrade(userId, trade);

	try {
		if (process.env.TRADING_ENABLED?.toLowerCase() !== 'true') {
			updateTrade(tradeId, {
				status: 'dry_run',
				error: 'TRADING_ENABLED=false (dry-run mode)'
			});
			return { tradeId, status: 'dry_run', message: 'Dry-run only - trading disabled' };
		}
		const wallet = getWalletKeypair(userId, walletId);
		if (!wallet?.publicKey) throw new Error('Wallet keypair is invalid or not decrypted');
		const balance = await getWalletBalance(wallet.publicKey.toBase58());
		if (balance < BigInt(amount)) {
			throw new Error(`Insufficient balance: ${balance.toString()} lamports, need ${amount}`);
		}
		const quote = await getQuote({ inputMint, outputMint, amount, slippageBps });
		if (BigInt(quote.outAmount || 0) === 0n) throw new Error('Quote returned zero output - possibly no liquidity');
		const swapResponse = await axios.post(`${jupiterBaseUrl}/swap`, {
			quoteResponse: quote,
			userPublicKey: wallet.publicKey.toBase58(),
			dynamicComputeUnitLimit: true,
			computeUnitLimit: MAX_COMPUTE_UNITS,
			prioritizationFeeLamports: Math.min(MAX_PRIORITY_FEE_LAMPORTS, Math.floor(Number(amount) / 1000000))
		}, { timeout: 10000 });
		if (!swapResponse.data?.swapTransaction) throw new Error('Jupiter returned invalid swap transaction');
		const transaction = VersionedTransaction.deserialize(Buffer.from(swapResponse.data.swapTransaction, 'base64'));
		transaction.sign([wallet]);
		const signature = await connection.sendRawTransaction(transaction.serialize(), { maxRetries: 2, skipPreflight: false });
		const confirmation = await Promise.race([
			connection.confirmTransaction(signature, 'confirmed'),
			new Promise((_, reject) => setTimeout(() => reject(new Error('Transaction confirmation timed out')), MIN_CONFIRMATION_TIMEOUT))
		]);
		if (confirmation.value.err) throw new Error(`Transaction failed on-chain: ${JSON.stringify(confirmation.value.err)}`);
		updateTrade(tradeId, { status: 'submitted', txSignature: signature, error: null });
		return { tradeId, status: 'submitted', signature, outputAmount: String(quote.outAmount) };
	} catch (error) {
		const errorMessage = String(error.response?.data?.error || error.message).slice(0, 255);
		updateTrade(tradeId, { status: 'failed', txSignature: null, error: errorMessage });
		error.tradeId = tradeId;
		throw error;
	}
}

module.exports = { getQuote, executeSwap };
