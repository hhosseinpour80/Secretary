# PLAN.md — Secretary System Architecture & Execution Roadmap

## 1. Tech Stack & Environment
- **Runtime & Language:** Node.js 22.12+ on the 22 line or Node.js 24 with TypeScript (`strict: true`)
- **Bot Framework:** `grammY` (long polling)
- **Database & ORM:** SQLite (`better-sqlite3`) for local MVP via `Drizzle ORM`
- **Date & Timezone Engine:** `date-fns-jalali`, `date-fns-tz` with a configurable IANA time zone (default `Asia/Tehran`)

## 2. Database Schema (`src/db/schema.ts`)
- `users`: id, telegram_id, timezone, created_at
- `captures`: id, user_id, raw_text, source_type, telegram_message_id, status, created_at
- `tasks`: id, user_id, capture_id, title, status, priority, category, due_at, created_at
- `events`: id, user_id, capture_id, title, start_at, end_at, location, category, created_at
- `memories`: id, user_id, capture_id, type, subject, content, tags, metadata, created_at
- `rules`: id, user_id, capture_id, natural_rule, is_active, created_at
- `reminders`: id, user_id, target_type, target_id, message, remind_at, status, created_at

## 3. Milestones
- **Milestone 1:** Foundation, Drizzle SQLite schema, and Jalali time utility service.
- **Milestone 2:** Multimodal AI extraction pipeline (Text/Voice -> Structured JSON).
- **Milestone 3:** Telegram bot handler & Optimistic UX confirmation messages.
- **Milestone 4:** Grounded Q&A recall and durable reminder scheduler.
