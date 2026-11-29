# Secretary

Secretary is a self-hosted Telegram assistant for turning scattered messages and voice notes into tasks, calendar events, notes and reminders. It stores records in SQLite on your machine and is designed for quick capture from a private chat. The interface is in English. English and Persian input are supported, including Jalali dates in Persian messages.

## Try the demo

Send a message such as “I have a team meeting tomorrow at 10 AM. Send the report by 9 AM, and remind me at 8 AM to call the venue.”. Secretary confirms the entries in one reply. `/tasks` shows the report, `/events` shows the meeting, and the reminder arrives when it is due. **Undo capture** removes the saved entries and cancels their remaining reminders.

Run the same workflow with example data, a simulated Telegram API and stubbed AI responses. The test runs locally without credentials after installation and also checks voice capture.

```sh
npm ci
npm run demo
```

## Set up your own bot

Use Node.js 22.12+ on the 22 line, or Node.js 24, and npm. You will need a Telegram bot token, your numeric Telegram user ID, and an OpenRouter key.

1. Create a dedicated bot with [@BotFather](https://t.me/BotFather). To look up your user ID using Telegram's Bot API, send `/start` to your new bot, call `getUpdates` with that bot's token, and copy `message.from.id` from the private update. Do this before Secretary starts polling. Treat the token as a password.
2. From the project directory, install dependencies and create `.env` on your first setup.

   ```sh
   npm ci
   cp -n .env.example .env
   chmod 600 .env
   ```

3. Set `TELEGRAM_BOT_TOKEN`, `TELEGRAM_ALLOWED_USER_IDS`, `OPENROUTER_API_KEY` and `AI_MODEL` in `.env`. Choose an [OpenRouter model with a zero-data-retention endpoint](https://openrouter.ai/docs/guides/features/zdr) and check its pricing. `DEFAULT_TIMEZONE` defaults to `Asia/Tehran`. Set `OPENAI_API_KEY` or `GROQ_API_KEY` for voice input. A spoken morning briefing uses `OPENAI_API_KEY`.
4. Run `npm start` and send `/start` to the bot in a private chat. Startup applies migrations automatically. Keep the process running for reminders and the morning briefing at 06:00 in your configured timezone.

If your network uses an HTTP proxy, export your usual `HTTPS_PROXY` and `NO_PROXY` settings and start with `NODE_USE_ENV_PROXY=1 npm start` (Node.js 24.5+ or 22.21+).

For a live smoke test, use a dedicated bot and a fresh `DATABASE_URL`. Send sample text and a short voice note, verify `/tasks` and `/events`, and set a reminder a few minutes ahead. Use **Undo capture** on a test entry and check that it disappears from the lists.

| Command | What it does |
| --- | --- |
| `/tasks` | View, complete or delete active tasks. `/tasks all` and `/tasks done` show other views. |
| `/events` | Review today's and upcoming events grouped by day. |
| `/notes` | Browse notes and ideas, with optional filters such as `/notes idea`. |
| `/today` or `/briefing` | View the day's agenda immediately. |
| `/ask` | Ask about saved records. Answers include validated record references when available. |
| `/retry` | Retry the latest pending or failed capture using the stored text or Telegram file ID. |

## Data and delivery

- Telegram transports messages and voice notes. Only allowlisted users can use the bot in private chats. Removing an ID from `.env` and restarting also stops scheduled delivery to that user.
- The database is stored at `DATABASE_URL` (`./data/secretary.db` by default). OpenRouter receives text for extraction and selected records for recall. Secretary requests providers marked for zero data retention and disallows providers that collect data for training. If the model has no eligible endpoint, set `AI_MODEL` to one that does and use `/retry`; model fallback requires `AI_FALLBACK_MODEL` in `.env`. If enabled, OpenAI or Groq receives audio for transcription and OpenAI receives agenda text for spoken briefings. Voice transcription uses automatic language detection. Bot menus and briefings show Gregorian dates in your configured time zone. Recall answers can follow the language of the question.
- Secretary stores incoming text or the Telegram file ID before processing and deduplicates new Telegram messages by chat and message ID. Use `/retry` after an interruption. Undo removes the records created by that capture from SQLite. Messages previously sent to Telegram remain in the chat.
- Reminders are marked sent after Telegram confirms delivery. Interrupted attempts can be retried, so an unconfirmed request that Telegram actually received can result in a duplicate. Multi-message morning briefings resume from the first part without a saved confirmation. Voice is optional and the text remains available if audio fails.
- Keep `.env` and SQLite files out of Git. Before upgrading an existing installation, stop the bot and back up the SQLite database, including any WAL sidecars still present. Run a single instance per Telegram bot token.

## Development

```sh
npm run check
```

The test suite uses disposable SQLite databases and mocks for provider calls. The source is organized into Telegram handlers in `src/bot`, capture and scheduling logic in `src/services`, extraction and recall in `src/ai`, and the schema in `src/db`. Versioned migrations live in `drizzle`.

[MIT License](LICENSE)
