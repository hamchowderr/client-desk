ALTER TABLE "customers" ADD COLUMN "paused_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "pause_reason" text;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "check_again_on" text;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "held_by_customer" uuid;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "held_position" integer;