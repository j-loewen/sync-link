ALTER TABLE `devices` ADD `synced_profile_id` text;--> statement-breakpoint
ALTER TABLE `devices` ADD `synced_version` integer;--> statement-breakpoint
ALTER TABLE `devices` ADD `last_sync_at` integer;