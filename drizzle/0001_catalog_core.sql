CREATE TABLE "categories" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "categories_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"slug" text NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"parent_id" bigint,
	"age_scope" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"index_policy" text DEFAULT 'default' NOT NULL,
	"meta_title" text,
	"meta_description" text,
	"h1" text,
	"intro_text" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "categories_slug_key" UNIQUE("slug"),
	CONSTRAINT "categories_id_age_scope_key" UNIQUE("id","age_scope"),
	CONSTRAINT "categories_not_own_parent" CHECK ("categories"."parent_id" IS NULL OR "categories"."parent_id" <> "categories"."id"),
	CONSTRAINT "categories_slug_format" CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(slug) <= 80),
	CONSTRAINT "categories_slug_not_reserved" CHECK (slug NOT IN ('admin', 'adultos', 'api', 'app', 'assets', 'buscar', 'busca', 'canais', 'canal', 'categoria', 'categorias', 'conta', 'contato', 'denunciar', 'enviar', 'grupos', 'grupo', 'login', 'logout', 'moderacao', 'politica-de-privacidade', 'privacidade', 'robots', 'sitemap', 'sobre', 'static', 'termos', 'next', '_next')),
	CONSTRAINT "categories_name_length" CHECK (char_length(btrim("categories"."name")) BETWEEN 1 AND 80),
	CONSTRAINT "categories_description_length" CHECK ("categories"."description" IS NULL OR char_length("categories"."description") <= 1000),
	CONSTRAINT "categories_age_scope_valid" CHECK (age_scope IN ('general', 'adult')),
	CONSTRAINT "categories_status_valid" CHECK (status IN ('draft', 'published', 'hidden')),
	CONSTRAINT "categories_index_policy_valid" CHECK (index_policy IN ('default', 'noindex')),
	CONSTRAINT "categories_meta_lengths" CHECK (("categories"."meta_title" IS NULL OR char_length("categories"."meta_title") <= 120)
        AND ("categories"."meta_description" IS NULL OR char_length("categories"."meta_description") <= 320)
        AND ("categories"."h1" IS NULL OR char_length("categories"."h1") <= 120)
        AND ("categories"."intro_text" IS NULL OR char_length("categories"."intro_text") <= 2000))
);
--> statement-breakpoint
CREATE TABLE "communities" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "communities_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"type" text NOT NULL,
	"slug" text NOT NULL,
	"title" text NOT NULL,
	"description" text,
	"telegram_username" text NOT NULL,
	"normalized_telegram_url" text NOT NULL,
	"language" text DEFAULT 'pt-BR' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"age_rating" text DEFAULT 'general' NOT NULL,
	"age_rating_reviewed_at" timestamp with time zone,
	"index_policy" text DEFAULT 'default' NOT NULL,
	"verification_status" text DEFAULT 'unknown' NOT NULL,
	"last_verified_at" timestamp with time zone,
	"members_count" bigint,
	"members_count_source" text,
	"members_count_at" timestamp with time zone,
	"published_at" timestamp with time zone,
	"is_synthetic" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "communities_slug_key" UNIQUE("slug"),
	CONSTRAINT "communities_normalized_telegram_url_key" UNIQUE("normalized_telegram_url"),
	CONSTRAINT "communities_id_age_rating_key" UNIQUE("id","age_rating"),
	CONSTRAINT "communities_type_valid" CHECK (type IN ('group', 'channel')),
	CONSTRAINT "communities_status_valid" CHECK (status IN ('pending', 'published', 'rejected', 'archived', 'suspended')),
	CONSTRAINT "communities_age_rating_valid" CHECK (age_rating IN ('general', 'adult')),
	CONSTRAINT "communities_index_policy_valid" CHECK (index_policy IN ('default', 'noindex')),
	CONSTRAINT "communities_verification_status_valid" CHECK (verification_status IN ('unknown', 'active', 'invalid')),
	CONSTRAINT "communities_slug_format" CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(slug) <= 80),
	CONSTRAINT "communities_slug_not_reserved" CHECK (slug NOT IN ('admin', 'adultos', 'api', 'app', 'assets', 'buscar', 'busca', 'canais', 'canal', 'categoria', 'categorias', 'conta', 'contato', 'denunciar', 'enviar', 'grupos', 'grupo', 'login', 'logout', 'moderacao', 'politica-de-privacidade', 'privacidade', 'robots', 'sitemap', 'sobre', 'static', 'termos', 'next', '_next')),
	CONSTRAINT "communities_title_length" CHECK (char_length(btrim("communities"."title")) BETWEEN 1 AND 120),
	CONSTRAINT "communities_description_length" CHECK ("communities"."description" IS NULL OR char_length("communities"."description") <= 2000),
	CONSTRAINT "communities_telegram_username_format" CHECK (telegram_username ~ '^[a-z0-9_]{5,32}$'),
	CONSTRAINT "communities_normalized_url_matches_username" CHECK (normalized_telegram_url = 'https://t.me/' || telegram_username),
	CONSTRAINT "communities_language_format" CHECK ("communities"."language" ~ '^[a-z]{2,3}(-[A-Z]{2})?$'),
	CONSTRAINT "communities_members_count_consistent" CHECK (("communities"."members_count" IS NULL AND "communities"."members_count_source" IS NULL AND "communities"."members_count_at" IS NULL)
        OR ("communities"."members_count" IS NOT NULL AND "communities"."members_count" >= 0 AND "communities"."members_count_source" IS NOT NULL
            AND char_length(btrim("communities"."members_count_source")) BETWEEN 1 AND 40
            AND "communities"."members_count_at" IS NOT NULL)),
	CONSTRAINT "communities_published_has_published_at" CHECK ("communities"."status" <> 'published' OR "communities"."published_at" IS NOT NULL),
	CONSTRAINT "communities_published_has_reviewed_age_rating" CHECK ("communities"."status" <> 'published' OR "communities"."age_rating_reviewed_at" IS NOT NULL),
	CONSTRAINT "communities_adult_only_synthetic" CHECK ("communities"."age_rating" <> 'adult' OR "communities"."is_synthetic"),
	CONSTRAINT "communities_synthetic_never_published" CHECK (NOT ("communities"."is_synthetic" AND "communities"."status" = 'published'))
);
--> statement-breakpoint
CREATE TABLE "community_categories" (
	"community_id" bigint NOT NULL,
	"category_id" bigint NOT NULL,
	"age_rating" text NOT NULL,
	"is_primary" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "community_categories_pkey" PRIMARY KEY("community_id","category_id")
);
--> statement-breakpoint
ALTER TABLE "categories" ADD CONSTRAINT "categories_parent_scope_fk" FOREIGN KEY ("parent_id","age_scope") REFERENCES "public"."categories"("id","age_scope") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "community_categories" ADD CONSTRAINT "community_categories_community_fk" FOREIGN KEY ("community_id","age_rating") REFERENCES "public"."communities"("id","age_rating") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "community_categories" ADD CONSTRAINT "community_categories_category_fk" FOREIGN KEY ("category_id","age_rating") REFERENCES "public"."categories"("id","age_scope") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "categories_parent_position_idx" ON "categories" USING btree ("parent_id","position");--> statement-breakpoint
CREATE INDEX "categories_scope_status_idx" ON "categories" USING btree ("age_scope","status");--> statement-breakpoint
CREATE INDEX "communities_general_listing_idx" ON "communities" USING btree ("type","published_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "communities"."status" = 'published' AND "communities"."age_rating" = 'general';--> statement-breakpoint
CREATE INDEX "communities_adult_listing_idx" ON "communities" USING btree ("type","published_at" DESC NULLS LAST,"id" DESC NULLS LAST) WHERE "communities"."status" = 'published' AND "communities"."age_rating" = 'adult';--> statement-breakpoint
CREATE INDEX "communities_moderation_queue_idx" ON "communities" USING btree ("age_rating","status","updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "community_categories_one_primary_idx" ON "community_categories" USING btree ("community_id") WHERE "community_categories"."is_primary";--> statement-breakpoint
CREATE INDEX "community_categories_category_idx" ON "community_categories" USING btree ("category_id","community_id");