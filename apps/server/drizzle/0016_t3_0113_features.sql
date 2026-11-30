ALTER TABLE `boards` ADD `role_models` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `error_kind` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `output_schema_kind` text;--> statement-breakpoint
ALTER TABLE `runs` ADD `output_nudged` integer DEFAULT false NOT NULL;