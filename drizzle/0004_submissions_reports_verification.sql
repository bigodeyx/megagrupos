CREATE TABLE "community_change_pending" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "community_change_pending_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"community_id" bigint NOT NULL,
	"kind" text NOT NULL,
	"from_value" text NOT NULL,
	"to_value" text NOT NULL,
	"matched" boolean DEFAULT false NOT NULL,
	"txid" bigint DEFAULT txid_current() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "community_change_pending_one_per_kind" UNIQUE("community_id","kind"),
	CONSTRAINT "community_change_pending_kind_valid" CHECK (kind IN ('status', 'age_rating')),
	CONSTRAINT "community_change_pending_values_differ" CHECK ("community_change_pending"."from_value" <> "community_change_pending"."to_value")
);
--> statement-breakpoint
CREATE TABLE "reports" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "reports_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"community_id" bigint NOT NULL,
	"reason" text NOT NULL,
	"details" text,
	"reporter_contact" text,
	"reporter_contact_purged_at" timestamp with time zone,
	"status" text DEFAULT 'open' NOT NULL,
	"resolution_note" text,
	"resolved_at" timestamp with time zone,
	"legal_hold" boolean DEFAULT false NOT NULL,
	"reviewed_by" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reports_reason_valid" CHECK (reason IN ('dead_link', 'illegal', 'minors', 'non_consensual_intimate', 'wrong_age_rating', 'fraud', 'spam', 'copyright', 'other')),
	CONSTRAINT "reports_details_length" CHECK ("reports"."details" IS NULL OR char_length("reports"."details") <= 1000),
	CONSTRAINT "reports_contact_format" CHECK ("reports"."reporter_contact" IS NULL OR (char_length("reports"."reporter_contact") BETWEEN 3 AND 254 AND "reports"."reporter_contact" ~ '^[^@[:space:]]+@[^@[:space:]]+$')),
	CONSTRAINT "reports_purged_contact_is_null" CHECK ("reports"."reporter_contact_purged_at" IS NULL OR "reports"."reporter_contact" IS NULL),
	CONSTRAINT "reports_status_valid" CHECK (status IN ('open', 'reviewing', 'actioned', 'dismissed')),
	CONSTRAINT "reports_resolution_note_length" CHECK ("reports"."resolution_note" IS NULL OR char_length("reports"."resolution_note") <= 500),
	CONSTRAINT "reports_resolved_at_matches_status" CHECK (("reports"."status" IN ('actioned', 'dismissed')) = ("reports"."resolved_at" IS NOT NULL)),
	CONSTRAINT "reports_grave_reason_has_legal_hold" CHECK (reason NOT IN ('illegal', 'minors', 'non_consensual_intimate') OR legal_hold)
);
--> statement-breakpoint
CREATE TABLE "submission_categories" (
	"submission_id" bigint NOT NULL,
	"category_id" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "submission_categories_pkey" PRIMARY KEY("submission_id","category_id")
);
--> statement-breakpoint
CREATE TABLE "submissions" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "submissions_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"type" text NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"raw_telegram_url" text NOT NULL,
	"telegram_username" text NOT NULL,
	"normalized_telegram_url" text NOT NULL,
	"language" text DEFAULT 'pt-BR' NOT NULL,
	"proposed_age_rating" text DEFAULT 'general' NOT NULL,
	"suggested_category_name" text,
	"contact" text,
	"contact_purged_at" timestamp with time zone,
	"status" text DEFAULT 'received' NOT NULL,
	"reviewed_at" timestamp with time zone,
	"reviewed_by" bigint,
	"community_id" bigint,
	"rejection_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "submissions_type_valid" CHECK (type IN ('group', 'channel')),
	CONSTRAINT "submissions_title_length" CHECK (char_length(btrim("submissions"."title")) BETWEEN 1 AND 120),
	CONSTRAINT "submissions_description_length" CHECK ("submissions"."description" IS NULL OR char_length("submissions"."description") <= 2000),
	CONSTRAINT "submissions_raw_url_length" CHECK (char_length("submissions"."raw_telegram_url") BETWEEN 1 AND 300),
	CONSTRAINT "submissions_telegram_username_format" CHECK (telegram_username ~ '^[a-z0-9_]{5,32}$'),
	CONSTRAINT "submissions_normalized_url_matches_username" CHECK (normalized_telegram_url = 'https://t.me/' || telegram_username),
	CONSTRAINT "submissions_language_format" CHECK ("submissions"."language" ~ '^[a-z]{2,3}(-[A-Z]{2})?$'),
	CONSTRAINT "submissions_proposed_age_rating_valid" CHECK (proposed_age_rating IN ('general', 'adult')),
	CONSTRAINT "submissions_suggested_category_length" CHECK ("submissions"."suggested_category_name" IS NULL OR char_length(btrim("submissions"."suggested_category_name")) BETWEEN 1 AND 80),
	CONSTRAINT "submissions_contact_format" CHECK ("submissions"."contact" IS NULL OR (char_length("submissions"."contact") BETWEEN 3 AND 254 AND "submissions"."contact" ~ '^[^@[:space:]]+@[^@[:space:]]+$')),
	CONSTRAINT "submissions_purged_contact_is_null" CHECK ("submissions"."contact_purged_at" IS NULL OR "submissions"."contact" IS NULL),
	CONSTRAINT "submissions_status_valid" CHECK (status IN ('received', 'approved', 'rejected', 'duplicate', 'spam')),
	CONSTRAINT "submissions_reviewed_at_matches_status" CHECK (("submissions"."status" = 'received') = ("submissions"."reviewed_at" IS NULL)),
	CONSTRAINT "submissions_community_only_when_approved" CHECK (("submissions"."status" = 'approved') = ("submissions"."community_id" IS NOT NULL)),
	CONSTRAINT "submissions_rejection_reason_valid" CHECK ((status = 'rejected' AND (rejection_reason IS NULL OR rejection_reason IN ('policy', 'invalid_link', 'not_public', 'wrong_type', 'low_quality', 'other'))) OR (status <> 'rejected' AND rejection_reason IS NULL))
);
--> statement-breakpoint
CREATE TABLE "verification_logs" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "verification_logs_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"community_id" bigint NOT NULL,
	"outcome" text NOT NULL,
	"method" text NOT NULL,
	"evidence_summary" text,
	"actor_id" bigint,
	"checked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "verification_logs_outcome_valid" CHECK (outcome IN ('active', 'invalid', 'unknown', 'error')),
	CONSTRAINT "verification_logs_method_valid" CHECK (method IN ('manual', 'format_check')),
	CONSTRAINT "verification_logs_evidence_length" CHECK ("verification_logs"."evidence_summary" IS NULL OR char_length("verification_logs"."evidence_summary") <= 280)
);
--> statement-breakpoint
ALTER TABLE "community_change_pending" ADD CONSTRAINT "community_change_pending_community_id_communities_id_fk" FOREIGN KEY ("community_id") REFERENCES "public"."communities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reports" ADD CONSTRAINT "reports_community_id_communities_id_fk" FOREIGN KEY ("community_id") REFERENCES "public"."communities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "submission_categories" ADD CONSTRAINT "submission_categories_submission_id_submissions_id_fk" FOREIGN KEY ("submission_id") REFERENCES "public"."submissions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "submission_categories" ADD CONSTRAINT "submission_categories_category_id_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."categories"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "submissions" ADD CONSTRAINT "submissions_community_id_communities_id_fk" FOREIGN KEY ("community_id") REFERENCES "public"."communities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "verification_logs" ADD CONSTRAINT "verification_logs_community_id_communities_id_fk" FOREIGN KEY ("community_id") REFERENCES "public"."communities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "reports_queue_idx" ON "reports" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "reports_community_idx" ON "reports" USING btree ("community_id","status");--> statement-breakpoint
CREATE INDEX "reports_grave_open_idx" ON "reports" USING btree ("created_at") WHERE reason IN ('illegal', 'minors', 'non_consensual_intimate') AND status IN ('open', 'reviewing');--> statement-breakpoint
CREATE INDEX "submission_categories_category_idx" ON "submission_categories" USING btree ("category_id");--> statement-breakpoint
CREATE UNIQUE INDEX "submissions_one_received_per_url_idx" ON "submissions" USING btree ("normalized_telegram_url") WHERE "submissions"."status" = 'received';--> statement-breakpoint
CREATE INDEX "submissions_queue_idx" ON "submissions" USING btree ("status","created_at");--> statement-breakpoint
CREATE INDEX "submissions_age_queue_idx" ON "submissions" USING btree ("proposed_age_rating","status","created_at");--> statement-breakpoint
CREATE INDEX "submissions_community_idx" ON "submissions" USING btree ("community_id") WHERE "submissions"."community_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "submissions_normalized_url_idx" ON "submissions" USING btree ("normalized_telegram_url");--> statement-breakpoint
CREATE INDEX "verification_logs_community_idx" ON "verification_logs" USING btree ("community_id","checked_at" DESC NULLS LAST);