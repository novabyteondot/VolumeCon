# Pump Bot

A private Solana trading dashboard for configuring wallets, requesting quotes, executing Jupiter swaps, and running scheduled trades. It includes operator authentication, CSRF protection, rate limiting, SQLite persistence, encrypted wallet storage, trade history, and analytics.

> **Warning:** This software can submit real blockchain transactions and move funds. Test on devnet first and verify every setting before enabling mainnet trading. Loss of private keys or misuse of an active trading configuration can cause irreversible loss.

## Features

- Operator registration and login
- Approved-operator restrictions
- Mainnet and Solana devnet support
- Jupiter quote and swap integration
- Encrypted wallet secret-key storage
- Active-wallet selection
- Devnet airdrop requests
- Scheduled trades with `node-cron`
- Trade queueing and scheduler safeguards
- SQLite wallet, trade, account, session, and configuration storage
- CSRF protection and swap rate limiting
- Web dashboard for configuration and monitoring

## Requirements

- Node.js 22 or newer (the project uses `node:sqlite`)
- npm
- A Solana RPC endpoint
- A Jupiter API endpoint
- Internet access

## Installation

```powershell
npm install
```

## Environment Configuration

Create or update `.env` in the project root. Do not commit this file or real private keys to source control.

```dotenv
SOLANA_RPC_URL=https://api.mainnet-beta.solana.com
TRADING_ENABLED=false
WALLET_ENCRYPTION_KEY=replace-with-a-long-random-secret
JUPITER_API_URL=https://quote-api.jup.ag/v6
OPERATOR_EMAIL=operator@example.com
OPERATOR_EMAIL_2=second-operator@example.com
PORT=3000
NODE_ENV=production
TRADE_CRON=*/5 * * * *
```

### Environment variables

| Variable | Description |
|---|---|
| `SOLANA_RPC_URL` | Solana RPC endpoint. Include `devnet` or `mainnet-beta` in the endpoint as appropriate. |
| `TRADING_ENABLED` | Set to `true` only when live trading is intentionally enabled. |
| `WALLET_ENCRYPTION_KEY` | Secret used to encrypt imported wallet keys. Use a strong, unique, randomly generated value and back it up securely. |
| `JUPITER_API_URL` | Jupiter quote/swap API base URL. |
| `OPERATOR_EMAIL` | Primary approved operator email. |
| `OPERATOR_EMAIL_2` | Optional second approved operator email. |
| `PORT` | Web server port. Defaults to `3000`. |
| `NODE_ENV` | Set to `production` to enable secure session cookies. |
| `TRADE_CRON` | Cron schedule for automated trades. The default runs every five minutes. |

Generate a suitable encryption key with PowerShell:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

## Wallet Setup

Wallets can be imported through the dashboard or through `wallets.json`.

`wallets.json` has this format:

```json
{
  "wallets": [
    {
      "id": 1,
      "name": "Wallet 1",
      "secretKey": "base58-private-key-or-private-key-json-array"
    }
  ]
}
```

The file is imported for the configured operator account during startup. Imported private keys are encrypted in SQLite; the original values should then be removed from `wallets.json` and the file protected or deleted.

Never put real private keys into screenshots, logs, issue reports, or source control.

## Running

Start the dashboard:

```powershell
npm start
```

Open:

```text
http://localhost:3000
```

The server will report whether it detected mainnet or another network and whether trading is enabled.

## Safe Testing Workflow

1. Configure a devnet RPC URL.
2. Set `TRADING_ENABLED=false` or use a devnet network.
3. Create an operator account.
4. Import or create test wallets.
5. Request devnet SOL where supported.
6. Configure a test token and trade size.
7. Test quotes and trade behavior.
8. Review the database trade records and server logs.
9. Only after full verification, and while explicitly accepting the risk, set `TRADING_ENABLED=true` for mainnet.

On mainnet, manual swaps and scheduler startup are blocked unless `TRADING_ENABLED=true`.

## Scheduler

The scheduler reads enabled user configurations and selected active wallets. It:

- Uses a cron expression from `TRADE_CRON`
- Prevents overlapping ticks
- Processes wallets through a concurrency queue
- Skips users or wallets with missing setup
- Records executed trades in SQLite

Valid cron intervals can use standard five-field cron syntax. Six-field expressions may be used for seconds, but the first seconds interval must be at least 10 seconds.

Example:

```dotenv
TRADE_CRON=*/5 * * * *
```

This runs every five minutes.

## Data Files

- `pump-bot.sqlite` — users, sessions, wallet metadata, encrypted secrets, configuration, and trades
- `wallets.json` — optional startup wallet import data
- `.env` — local configuration and secrets

Back up the database and encryption key separately and securely. Losing the encryption key may make stored wallet private keys unrecoverable.

## API Overview

All trading and account routes are operator-restricted. Important routes include:

- `POST /api/auth/register`
- `POST /api/auth/login`
- `POST /api/auth/logout`
- `GET /api/me`
- `GET /api/config`
- `POST /api/config`
- `GET /api/wallets`
- `POST /api/wallets/import`
- `POST /api/wallets/selection`
- `POST /api/trades/quote`
- `POST /api/trades/swap`
- `GET /api/trades`
- `GET /api/analytics`
- `POST /api/start`
- `POST /api/stop`
- `GET /api/status`

Mutating requests require the CSRF token returned by `/api/csrf-token` and an authenticated session cookie.

## Security Notes

- Do not expose this application to untrusted networks without deployment-grade authentication and TLS.
- Keep `.env`, `wallets.json`, SQLite databases, backups, and private keys out of git repositories.
- Rotate the RPC key and wallet encryption key if exposed.
- Use dedicated wallets with limited balances where possible.
- Review Jupiter routes and Solana transaction output before live use.
- The current swap endpoint limits requests to 10 per minute per authenticated operator.
- `NODE_ENV=production` enables secure session cookies.

## Project Structure

```text
index.js          Express server, authentication, API routes, and dashboard startup
db.js             SQLite schema and database operations
auth.js           Password and session helpers
walletManager.js  Wallet import, encryption, decryption, and balances
trader.js         Jupiter quotes and Solana swap execution
scheduler.js      Cron scheduling and trade queue
script.js         Browser dashboard behavior
index.html        Dashboard markup and styles
wallets.json      Optional startup wallet import file
.env              Local environment configuration
```

## License

ISC
