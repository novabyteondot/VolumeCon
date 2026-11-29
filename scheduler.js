const cron = require('node-cron');
const PQueueModule = require('p-queue');
const PQueue = PQueueModule.default || PQueueModule;
const { listEnabledConfigs, listActiveWallets } = require('./db');
const { executeSwap } = require('./trader');

let scheduledTask;
let isExecuting = false;
const tradeQueue = new PQueue({ concurrency: 3 });

function startScheduler(onTick) {
	const expression = process.env.TRADE_CRON || '*/5 * * * *';
	if (!cron.validate(expression)) {
		throw new Error(`Invalid TRADE_CRON expression: ${expression}`);
	}

	const minIntervalSeconds = 10;
	const cronFields = expression.trim().split(/\s+/);
	const secondInterval = cronFields.length === 6 && cronFields[0].startsWith('*/')
		? Number(cronFields[0].slice(2))
		: null;
	if (secondInterval !== null && secondInterval < minIntervalSeconds) {
		throw new Error(`TRADE_CRON interval must be at least ${minIntervalSeconds} seconds`);
	}

	if (scheduledTask) {
		console.log('Stopping existing scheduler...');
		scheduledTask.stop();
	}

	scheduledTask = cron.schedule(expression, async () => {
		if (isExecuting) {
			console.warn('Previous tick still executing, skipping this one');
			return;
		}

		isExecuting = true;
		const tickStartTime = Date.now();
		const configs = listEnabledConfigs();
		const seenUserIds = new Set();

		try {
			console.log(`[Scheduler] Tick started at ${new Date().toISOString()} (${configs.length} configs)`);
			const uniqueConfigs = configs.filter((config) => {
				if (seenUserIds.has(config.user_id)) {
					console.warn(`Duplicate config for user ${config.user_id}, skipping`);
					return false;
				}
				seenUserIds.add(config.user_id);
				return true;
			});

			const results = await Promise.allSettled(uniqueConfigs.map(async (config) => {
				if (onTick) await onTick(config);
				const activeWallets = listActiveWallets(config.user_id);
				if (!activeWallets.length) {
					console.warn(`[Scheduler] No active wallets for user ${config.email}, skipping`);
					return { email: config.email, status: 'skipped', reason: 'no_active_wallets' };
				}

				const tradeResults = await Promise.allSettled(activeWallets.map((wallet) => tradeQueue.add(async () => {
					console.log(`[Scheduler] Processing ${config.email} wallet ${wallet.id} (token: ${config.token_mint})`);
					return executeSwap({
						userId: config.user_id,
						walletId: wallet.id,
						inputMint: 'So11111111111111111111111111111111111111112',
						outputMint: config.token_mint,
						amount: config.trade_size_lamports,
						slippageBps: 500
					});
				})));

				const walletsTraded = tradeResults.filter((result) => result.status === 'fulfilled').length;
				const walletsFailed = tradeResults.filter((result) => result.status === 'rejected').length;
				return { email: config.email, status: 'completed', walletsTraded, walletsFailed };
			}));

			const successful = results.filter((result) => result.status === 'fulfilled').length;
			const failed = results.filter((result) => result.status === 'rejected').length;
			const tickDuration = Date.now() - tickStartTime;
			console.log(`[Scheduler] Tick completed: ${successful} succeeded, ${failed} failed (${tickDuration}ms)`);
			if (tickDuration > 240000) {
				console.warn(`[Scheduler] Tick took ${tickDuration / 1000}s - may exceed the next interval`);
			}
		} catch (error) {
			console.error('[Scheduler] Unexpected error during tick:', error);
		} finally {
			isExecuting = false;
		}
	});

	console.log(`Scheduler started with cron expression: "${expression}"`);
	return scheduledTask;
}

async function stopScheduler() {
	if (!scheduledTask) return;

	console.log('Stopping scheduler...');
	scheduledTask.stop();
	scheduledTask = undefined;
	console.log('Waiting for in-flight trades to complete...');
	await tradeQueue.onIdle();
	console.log('Scheduler stopped cleanly');
}

function isSchedulerRunning() {
	return Boolean(scheduledTask);
}

function getSchedulerStats() {
	return {
		running: Boolean(scheduledTask),
		queueSize: tradeQueue.size,
		queuePending: tradeQueue.pending
	};
}

module.exports = { startScheduler, stopScheduler, isSchedulerRunning, getSchedulerStats };
