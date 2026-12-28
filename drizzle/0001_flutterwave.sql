ALTER TABLE "payments" ADD COLUMN "provider_id" text;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "provider_reference" text;--> statement-breakpoint
ALTER TABLE "payments" ADD COLUMN "url_expires_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "payments_provider_reference" ON "payments" USING btree ("provider_reference");