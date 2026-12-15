CREATE TABLE `conflicts` (
	`id` text PRIMARY KEY NOT NULL,
	`origin` text NOT NULL,
	`device_id` text,
	`user_id` text,
	`kind` text NOT NULL,
	`table_schema` text,
	`table_name` text NOT NULL,
	`device_table` text NOT NULL,
	`key` text NOT NULL,
	`column` text,
	`base_value` text,
	`server_value` text,
	`device_value` text,
	`created_at` integer DEFAULT (cast(unixepoch('subsec') * 1000 as integer)) NOT NULL,
	`resolved_at` integer,
	`resolution` text,
	FOREIGN KEY (`device_id`) REFERENCES `devices`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`user_id`) REFERENCES `sync_users`(`id`) ON UPDATE no action ON DELETE set null
);
--> statement-breakpoint
CREATE UNIQUE INDEX `conflicts_origin_uq` ON `conflicts` (`origin`);--> statement-breakpoint
CREATE INDEX `conflicts_open_idx` ON `conflicts` (`resolved_at`,`created_at`);