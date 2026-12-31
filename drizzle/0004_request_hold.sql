ALTER TABLE "requests" ADD COLUMN "held_from" text;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "held_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "hold_reason" text;--> statement-breakpoint
ALTER TABLE "requests" ADD COLUMN "check_again_on" text;