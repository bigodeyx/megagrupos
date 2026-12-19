CREATE TABLE "moderation_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "moderation_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"community_id" bigint,
	"category_id" bigint,
	"action" text NOT NULL,
	"from_value" text,
	"to_value" text,
	"reason_code" text,
	"actor_id" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "moderation_events_exactly_one_target" CHECK (num_nonnulls("moderation_events"."community_id", "moderation_events"."category_id") = 1),
	CONSTRAINT "moderation_events_action_valid" CHECK (action IN ('approve', 'reject', 'suspend', 'restore', 'archive', 'confirm_age_rating', 'reclassify_age', 'move_category', 'change_slug')),
	CONSTRAINT "moderation_events_reason_valid" CHECK (reason_code IS NULL OR reason_code IN ('policy_violation', 'adult_content', 'illegal_content', 'spam', 'duplicate', 'invalid_link', 'inactive', 'owner_request', 'other')),
	CONSTRAINT "moderation_events_values_length" CHECK (("moderation_events"."from_value" IS NULL OR char_length("moderation_events"."from_value") <= 120)
        AND ("moderation_events"."to_value" IS NULL OR char_length("moderation_events"."to_value") <= 120))
);
--> statement-breakpoint
CREATE TABLE "slug_redirects" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "slug_redirects_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"entity_type" text NOT NULL,
	"community_id" bigint,
	"category_id" bigint,
	"old_slug" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slug_redirects_entity_type_old_slug_key" UNIQUE("entity_type","old_slug"),
	CONSTRAINT "slug_redirects_entity_type_valid" CHECK (entity_type IN ('community', 'category')),
	CONSTRAINT "slug_redirects_target_matches_type" CHECK (("slug_redirects"."entity_type" = 'community' AND "slug_redirects"."community_id" IS NOT NULL AND "slug_redirects"."category_id" IS NULL)
        OR ("slug_redirects"."entity_type" = 'category' AND "slug_redirects"."category_id" IS NOT NULL AND "slug_redirects"."community_id" IS NULL)),
	CONSTRAINT "slug_redirects_slug_format" CHECK (old_slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(old_slug) <= 80),
	CONSTRAINT "slug_redirects_slug_not_reserved" CHECK (old_slug NOT IN ('admin', 'adultos', 'api', 'app', 'assets', 'buscar', 'busca', 'canais', 'canal', 'categoria', 'categorias', 'conta', 'contato', 'denunciar', 'enviar', 'grupos', 'grupo', 'login', 'logout', 'moderacao', 'politica-de-privacidade', 'privacidade', 'robots', 'sitemap', 'sobre', 'static', 'termos', 'next', '_next'))
);
--> statement-breakpoint
ALTER TABLE "moderation_events" ADD CONSTRAINT "moderation_events_community_id_communities_id_fk" FOREIGN KEY ("community_id") REFERENCES "public"."communities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "moderation_events" ADD CONSTRAINT "moderation_events_category_id_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."categories"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slug_redirects" ADD CONSTRAINT "slug_redirects_community_id_communities_id_fk" FOREIGN KEY ("community_id") REFERENCES "public"."communities"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slug_redirects" ADD CONSTRAINT "slug_redirects_category_id_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "public"."categories"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "moderation_events_community_idx" ON "moderation_events" USING btree ("community_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "moderation_events_category_idx" ON "moderation_events" USING btree ("category_id","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "slug_redirects_community_idx" ON "slug_redirects" USING btree ("community_id");--> statement-breakpoint
CREATE INDEX "slug_redirects_category_idx" ON "slug_redirects" USING btree ("category_id");