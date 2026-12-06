CREATE TABLE `tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`directory` text NOT NULL,
	`name` text NOT NULL,
	`prompt` text NOT NULL,
	`order` integer NOT NULL,
	`status` text DEFAULT 'open' NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `tasks_directory_order_unique` ON `tasks` (`directory`,`order`);