CREATE TABLE `telegram_captures` (
	`chat_id` integer NOT NULL,
	`message_id` integer NOT NULL,
	`capture_id` integer,
	PRIMARY KEY(`chat_id`, `message_id`),
	FOREIGN KEY (`capture_id`) REFERENCES `captures`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE TABLE `__new_briefing_deliveries` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`telegram_id` integer NOT NULL,
	`briefing_date` text NOT NULL,
	`sent_at` integer,
	`claim_until` integer,
	`pending_messages` text
);
--> statement-breakpoint
INSERT INTO `__new_briefing_deliveries` (id, telegram_id, briefing_date, sent_at)
SELECT id, telegram_id, briefing_date, sent_at FROM `briefing_deliveries`;--> statement-breakpoint
DROP TABLE `briefing_deliveries`;--> statement-breakpoint
ALTER TABLE `__new_briefing_deliveries` RENAME TO `briefing_deliveries`;--> statement-breakpoint
CREATE UNIQUE INDEX `briefing_deliveries_telegram_date_unique` ON `briefing_deliveries` (`telegram_id`,`briefing_date`);--> statement-breakpoint
ALTER TABLE `captures` ADD `telegram_file_id` text;--> statement-breakpoint
ALTER TABLE `captures` ADD `audio_mime_type` text;--> statement-breakpoint
ALTER TABLE `reminders` ADD `delivery_attempts` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `reminders` ADD `delivery_available_at` integer;--> statement-breakpoint
ALTER TABLE `tasks` ADD `reminder_claim_until` integer;
