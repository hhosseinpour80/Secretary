CREATE TABLE `briefing_deliveries` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`telegram_id` integer NOT NULL,
	`briefing_date` text NOT NULL,
	`sent_at` integer DEFAULT (unixepoch() * 1000) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `briefing_deliveries_telegram_date_unique` ON `briefing_deliveries` (`telegram_id`,`briefing_date`);