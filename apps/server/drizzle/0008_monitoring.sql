CREATE TABLE `sync_log` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`kind` text NOT NULL,
	`ok` integer NOT NULL,
	`status` integer NOT NULL,
	`code` text,
	`message` text,
	`device_id` text,
	`device_name` text DEFAULT '' NOT NULL,
	`user_id` text,
	`username` text DEFAULT '' NOT NULL,
	`ip` text DEFAULT '' NOT NULL,
	`duration_ms` integer NOT NULL,
	`details` text
);
--> statement-breakpoint
CREATE INDEX `sync_log_at_idx` ON `sync_log` (`at`);--> statement-breakpoint
CREATE INDEX `sync_log_device_idx` ON `sync_log` (`device_id`,`id`);--> statement-breakpoint
CREATE INDEX `sync_log_user_idx` ON `sync_log` (`user_id`,`id`);--> statement-breakpoint
ALTER TABLE `devices` ADD `sync_cursor` integer;