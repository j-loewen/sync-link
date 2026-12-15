ALTER TABLE `sync_users` ADD `source` text DEFAULT 'local' NOT NULL;--> statement-breakpoint
ALTER TABLE `sync_users` ADD `missing_since` integer;