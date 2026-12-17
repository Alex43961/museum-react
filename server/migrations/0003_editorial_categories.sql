CREATE TABLE "museum"."categories" (
	"id" uuid PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text,
	"current_slug" varchar(100) NOT NULL,
	"position" bigint NOT NULL,
	"visible" boolean DEFAULT true NOT NULL,
	"revision" bigint DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"cover_media_id" uuid,
	"cover_alt" text,
	"fallback_art" text DEFAULT 'museum',
	CONSTRAINT "categories_position_unique" UNIQUE("position") DEFERRABLE INITIALLY DEFERRED,
	CONSTRAINT "categories_name_nonempty" CHECK (btrim("museum"."categories"."name") <> ''),
	CONSTRAINT "categories_slug_format" CHECK ("museum"."categories"."current_slug" COLLATE "C" ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
	CONSTRAINT "categories_position_nonnegative" CHECK ("museum"."categories"."position" >= 0),
	CONSTRAINT "categories_revision_positive" CHECK ("museum"."categories"."revision" > 0),
	CONSTRAINT "categories_fallback_art" CHECK ("museum"."categories"."fallback_art" in ('museum', 'vessel', 'document', 'album')),
	CONSTRAINT "categories_cover_disabled" CHECK ("museum"."categories"."cover_media_id" is null and "museum"."categories"."cover_alt" is null)
);
--> statement-breakpoint
CREATE TABLE "museum"."category_catalog" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"revision" bigint DEFAULT 1 NOT NULL,
	CONSTRAINT "category_catalog_singleton" CHECK ("museum"."category_catalog"."id" = 1),
	CONSTRAINT "category_catalog_revision" CHECK ("museum"."category_catalog"."revision" > 0)
);
--> statement-breakpoint
CREATE TABLE "museum"."category_slugs" (
	"slug" varchar(100) PRIMARY KEY NOT NULL,
	"category_id" uuid,
	"registered_at" timestamp with time zone DEFAULT now() NOT NULL,
	"superseded_at" timestamp with time zone,
	"retired_at" timestamp with time zone,
	CONSTRAINT "category_slugs_owner_slug_unique" UNIQUE("category_id","slug"),
	CONSTRAINT "category_slugs_format" CHECK ("museum"."category_slugs"."slug" COLLATE "C" ~ '^[a-z0-9]+(-[a-z0-9]+)*$'),
	CONSTRAINT "category_slugs_retirement" CHECK (("museum"."category_slugs"."category_id" is null) = ("museum"."category_slugs"."retired_at" is not null))
);
--> statement-breakpoint
CREATE TABLE "museum"."editor_actors" (
	"id" uuid PRIMARY KEY NOT NULL,
	"user_id" uuid,
	"kind" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "editor_actors_user_unique" UNIQUE("user_id"),
	CONSTRAINT "editor_actors_kind" CHECK ("museum"."editor_actors"."kind" in ('editor', 'system')),
	CONSTRAINT "editor_actors_system_user" CHECK ("museum"."editor_actors"."kind" <> 'system' or "museum"."editor_actors"."user_id" is null)
);
--> statement-breakpoint
CREATE TABLE "museum"."editorial_commands" (
	"actor_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"operation" text NOT NULL,
	"source_fingerprint" "bytea",
	"request_hash" "bytea" NOT NULL,
	"resource_id" uuid NOT NULL,
	"http_status" smallint NOT NULL,
	"result" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone,
	CONSTRAINT "editorial_commands_actor_id_operation_id_pk" PRIMARY KEY("actor_id","operation_id"),
	CONSTRAINT "editorial_commands_operation" CHECK ("museum"."editorial_commands"."operation" in (
    'article_create', 'draft_save', 'article_publish', 'article_unpublish', 'version_restore',
    'article_trash', 'article_restore_from_trash', 'category_create', 'category_update',
    'category_reorder', 'category_visibility', 'category_delete', 'draft_import')),
	CONSTRAINT "editorial_commands_hash_size" CHECK (octet_length("museum"."editorial_commands"."request_hash") = 32),
	CONSTRAINT "editorial_commands_fingerprint" CHECK (
    ("museum"."editorial_commands"."operation" = 'draft_import') = ("museum"."editorial_commands"."source_fingerprint" is not null)
    and ("museum"."editorial_commands"."source_fingerprint" is null or octet_length("museum"."editorial_commands"."source_fingerprint") = 32)),
	CONSTRAINT "editorial_commands_result_object" CHECK (jsonb_typeof("museum"."editorial_commands"."result") = 'object'),
	CONSTRAINT "editorial_commands_status" CHECK ("museum"."editorial_commands"."http_status" = case
    when "museum"."editorial_commands"."operation" in ('article_create', 'article_publish', 'category_create', 'draft_import') then 201
    when "museum"."editorial_commands"."operation" = 'category_delete' then 204 else 200 end),
	CONSTRAINT "editorial_commands_expiry" CHECK (
    ("museum"."editorial_commands"."operation" = 'draft_save' and "museum"."editorial_commands"."expires_at" is not null and "museum"."editorial_commands"."expires_at" > "museum"."editorial_commands"."created_at")
    or ("museum"."editorial_commands"."operation" <> 'draft_save' and "museum"."editorial_commands"."expires_at" is null))
);
--> statement-breakpoint
CREATE TABLE "museum"."editorial_events" (
	"id" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "museum"."editorial_events_id_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"occurred_at" timestamp with time zone NOT NULL,
	"actor_id" uuid NOT NULL,
	"operation_id" uuid NOT NULL,
	"request_id" text NOT NULL,
	"action" text NOT NULL,
	"target_kind" text NOT NULL,
	"target_id" uuid,
	"version_no" integer,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	CONSTRAINT "editorial_events_action" CHECK ("museum"."editorial_events"."action" in (
    'article_created', 'draft_saved_manually', 'article_published', 'article_unpublished',
    'version_restored', 'article_trashed', 'article_restored_from_trash', 'category_created',
    'category_updated', 'category_slug_changed', 'category_hidden', 'category_shown',
    'category_reordered', 'category_deleted', 'draft_imported')),
	CONSTRAINT "editorial_events_target" CHECK (
    ("museum"."editorial_events"."target_kind" in ('article', 'category') and "museum"."editorial_events"."target_id" is not null)
    or ("museum"."editorial_events"."target_kind" = 'catalog' and "museum"."editorial_events"."target_id" is null)),
	CONSTRAINT "editorial_events_version" CHECK (
    "museum"."editorial_events"."version_no" is null or ("museum"."editorial_events"."target_kind" = 'article' and "museum"."editorial_events"."version_no" > 0)),
	CONSTRAINT "editorial_events_metadata" CHECK (jsonb_typeof("museum"."editorial_events"."metadata") = 'object')
);
--> statement-breakpoint
CREATE TABLE "museum"."editorial_save_retention" (
	"id" smallint PRIMARY KEY DEFAULT 1 NOT NULL,
	"purged_through" timestamp with time zone DEFAULT '-infinity'::timestamptz NOT NULL,
	CONSTRAINT "editorial_save_retention_singleton" CHECK ("museum"."editorial_save_retention"."id" = 1)
);
--> statement-breakpoint
ALTER TABLE "museum"."categories" ADD CONSTRAINT "categories_current_slug_fk" FOREIGN KEY ("id","current_slug") REFERENCES "museum"."category_slugs"("category_id","slug") ON DELETE NO ACTION ON UPDATE NO ACTION DEFERRABLE INITIALLY DEFERRED;--> statement-breakpoint
ALTER TABLE "museum"."category_slugs" ADD CONSTRAINT "category_slugs_category_id_categories_id_fk" FOREIGN KEY ("category_id") REFERENCES "museum"."categories"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "museum"."editor_actors" ADD CONSTRAINT "editor_actors_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "museum"."users"("id") ON DELETE set null ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "museum"."editorial_commands" ADD CONSTRAINT "editorial_commands_actor_id_editor_actors_id_fk" FOREIGN KEY ("actor_id") REFERENCES "museum"."editor_actors"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
ALTER TABLE "museum"."editorial_events" ADD CONSTRAINT "editorial_events_actor_id_editor_actors_id_fk" FOREIGN KEY ("actor_id") REFERENCES "museum"."editor_actors"("id") ON DELETE restrict ON UPDATE restrict;--> statement-breakpoint
CREATE INDEX "categories_visible_position_idx" ON "museum"."categories" USING btree ("position","id") WHERE "museum"."categories"."visible";--> statement-breakpoint
CREATE UNIQUE INDEX "category_slugs_one_unreplaced" ON "museum"."category_slugs" USING btree ("category_id") WHERE "museum"."category_slugs"."category_id" is not null and "museum"."category_slugs"."superseded_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "editor_actors_system_idx" ON "museum"."editor_actors" USING btree ("kind") WHERE "museum"."editor_actors"."kind" = 'system';--> statement-breakpoint
CREATE INDEX "editorial_commands_expiry_idx" ON "museum"."editorial_commands" USING btree ("expires_at","actor_id","operation_id") WHERE "museum"."editorial_commands"."expires_at" is not null;--> statement-breakpoint
CREATE INDEX "editorial_events_target_idx" ON "museum"."editorial_events" USING btree ("target_kind","target_id","occurred_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "editorial_events_actor_idx" ON "museum"."editorial_events" USING btree ("actor_id","occurred_at" DESC NULLS LAST,"id" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "editorial_events_time_idx" ON "museum"."editorial_events" USING btree ("occurred_at","id");
--> statement-breakpoint
CREATE FUNCTION museum.protect_category_slug() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Category slugs cannot be deleted' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.category_id IS NULL OR NEW.superseded_at IS NOT NULL THEN
      RAISE EXCEPTION 'New category slugs must be current' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.category_id IS NULL
     OR NEW.slug IS DISTINCT FROM OLD.slug
     OR NEW.registered_at IS DISTINCT FROM OLD.registered_at
     OR (NEW.category_id IS NOT NULL AND NEW.category_id IS DISTINCT FROM OLD.category_id)
     OR (OLD.superseded_at IS NOT NULL AND NEW.superseded_at IS DISTINCT FROM OLD.superseded_at)
     OR (NEW.category_id IS NULL AND NEW.superseded_at IS DISTINCT FROM OLD.superseded_at) THEN
    RAISE EXCEPTION 'Category slug history is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER protect_category_slug
BEFORE INSERT OR UPDATE OR DELETE ON museum.category_slugs
FOR EACH ROW EXECUTE FUNCTION museum.protect_category_slug();
--> statement-breakpoint
CREATE FUNCTION museum.require_current_category_slug() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  owner_id uuid;
BEGIN
  IF TG_TABLE_NAME = 'categories' THEN
    IF TG_OP = 'UPDATE' AND NEW.id IS DISTINCT FROM OLD.id THEN
      RAISE EXCEPTION 'Category identity is immutable' USING ERRCODE = '23514';
    END IF;
    owner_id := NEW.id;
  ELSIF TG_OP = 'UPDATE' THEN
    owner_id := OLD.category_id;
    IF NEW.category_id IS NULL AND EXISTS (SELECT 1 FROM museum.categories WHERE id = owner_id) THEN
      RAISE EXCEPTION 'Only deleted categories can retire slugs' USING ERRCODE = '23514';
    END IF;
  ELSE
    owner_id := NEW.category_id;
  END IF;

  IF EXISTS (
    SELECT 1 FROM museum.categories c
    WHERE c.id = owner_id AND NOT EXISTS (
      SELECT 1 FROM museum.category_slugs s
      WHERE s.category_id = c.id AND s.slug = c.current_slug AND s.superseded_at IS NULL
    )
  ) THEN
    RAISE EXCEPTION 'Category must point to its current slug' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER require_current_category_slug
AFTER INSERT OR UPDATE OF id, current_slug ON museum.categories
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION museum.require_current_category_slug();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER validate_category_slug_history
AFTER INSERT OR UPDATE ON museum.category_slugs
DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION museum.require_current_category_slug();
--> statement-breakpoint
CREATE FUNCTION museum.protect_editorial_records() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'editorial_save_retention' AND TG_OP = 'UPDATE' THEN
    IF NEW.purged_through >= OLD.purged_through THEN
      RETURN NEW;
    END IF;
  ELSIF TG_OP = 'DELETE' THEN
    IF TG_TABLE_NAME = 'editorial_events' THEN
      IF OLD.occurred_at <= clock_timestamp() - interval '8760 hours' THEN
        RETURN OLD;
      END IF;
    ELSIF TG_TABLE_NAME = 'editorial_commands' THEN
      IF OLD.expires_at <= clock_timestamp() THEN
        RETURN OLD;
      END IF;
    END IF;
  END IF;
  RAISE EXCEPTION 'Editorial record cannot be changed' USING ERRCODE = '23514';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER protect_category_catalog BEFORE DELETE ON museum.category_catalog
FOR EACH ROW EXECUTE FUNCTION museum.protect_editorial_records();
--> statement-breakpoint
CREATE TRIGGER protect_editorial_save_retention BEFORE UPDATE OR DELETE ON museum.editorial_save_retention
FOR EACH ROW EXECUTE FUNCTION museum.protect_editorial_records();
--> statement-breakpoint
CREATE TRIGGER protect_editorial_commands BEFORE UPDATE OR DELETE ON museum.editorial_commands
FOR EACH ROW EXECUTE FUNCTION museum.protect_editorial_records();
--> statement-breakpoint
CREATE TRIGGER protect_editorial_events BEFORE UPDATE OR DELETE ON museum.editorial_events
FOR EACH ROW EXECUTE FUNCTION museum.protect_editorial_records();
--> statement-breakpoint
INSERT INTO museum.category_catalog DEFAULT VALUES;
--> statement-breakpoint
INSERT INTO museum.editorial_save_retention DEFAULT VALUES;
--> statement-breakpoint
INSERT INTO museum.categories (id, name, description, current_slug, position, fallback_art) VALUES
  ('59661edd-d06b-4071-86e9-1e32002ca114', 'Вулицями рідного міста', 'Матеріали про вулиці, будівлі та міський простір.', 'vulytsiamy-ridnoho-mista', 0, 'museum'),
  ('f184cd18-2619-4fb1-8c9b-5dfd92e52393', 'Історія одного експоната', 'Окремий предмет і запитання, які він допомагає поставити.', 'istoriia-odnoho-eksponata', 1, 'vessel'),
  ('03dc7e0d-6100-4656-8946-60e326226224', 'Видатні особистості', 'Біографічні матеріали про людей, пов’язаних із містом.', 'vydatni-osobystosti', 2, 'document'),
  ('eecf422c-34d5-4101-8852-8ebbf26099be', 'Що може розповісти фотографія', 'Як розглядати світлини й помічати деталі.', 'shcho-mozhe-rozpovisty-fotohrafiia', 3, 'album');
--> statement-breakpoint
INSERT INTO museum.category_slugs (slug, category_id)
SELECT current_slug, id FROM museum.categories;
