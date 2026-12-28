ALTER TABLE "sessions" ADD COLUMN "second_step" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "staff" ADD COLUMN "totp_secret" "bytea";--> statement-breakpoint
ALTER TABLE "staff" ADD COLUMN "totp_pending" "bytea";--> statement-breakpoint
ALTER TABLE "staff" ADD COLUMN "totp_last_step" integer;--> statement-breakpoint
ALTER TABLE "staff" ADD COLUMN "recovery_codes" text[] DEFAULT '{}' NOT NULL;--> statement-breakpoint
-- Everyone on the staff list signs in again, so that nobody stays in without a second step.
DELETE FROM "sessions" WHERE "staff_id" IS NOT NULL;
