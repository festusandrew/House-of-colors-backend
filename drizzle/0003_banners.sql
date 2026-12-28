CREATE TABLE "banners" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"placement" text NOT NULL,
	"layout" text NOT NULL,
	"tone" text NOT NULL,
	"title" text NOT NULL,
	"text" text DEFAULT '' NOT NULL,
	"button" text DEFAULT '' NOT NULL,
	"link" text DEFAULT '' NOT NULL,
	"image" text,
	"discount_id" uuid,
	"starts" date NOT NULL,
	"ends" date,
	"paused" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "banners" ADD CONSTRAINT "banners_discount_id_discounts_id_fk" FOREIGN KEY ("discount_id") REFERENCES "public"."discounts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "banners_discount" ON "banners" USING btree ("discount_id");--> statement-breakpoint
-- The store moved its home rate from Lagos to Abuja. Saved fees and times are kept.
UPDATE "settings" SET "value" = jsonb_set(jsonb_set("value",
	'{delivery,standard}', ("value" #> '{delivery,standard}') - 'lagos' || jsonb_build_object('abuja', "value" #> '{delivery,standard,lagos}')),
	'{delivery,express}', ("value" #> '{delivery,express}') - 'lagos' || jsonb_build_object('abuja', "value" #> '{delivery,express,lagos}'))
WHERE "value" #> '{delivery,standard,lagos}' IS NOT NULL;--> statement-breakpoint
UPDATE "stories" SET "sections" = replace("sections"::text, 'Afternoon light in Lagos does half the work.', 'Afternoon light in Abuja does half the work.')::jsonb
WHERE "sections"::text LIKE '%Afternoon light in Lagos does half the work.%';
