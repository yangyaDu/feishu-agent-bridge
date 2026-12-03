CREATE TABLE `processed_events` (
	`event_id` text PRIMARY KEY NOT NULL,
	`created_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_processed_events_created_at` ON `processed_events` (`created_at`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`session_key` text PRIMARY KEY NOT NULL,
	`provider` text NOT NULL,
	`external_session_id` text,
	`project_key` text NOT NULL,
	`mode` text NOT NULL,
	`turn_count` integer DEFAULT 0 NOT NULL,
	`pending_summary` text,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
