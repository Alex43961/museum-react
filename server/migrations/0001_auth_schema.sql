CREATE TYPE "museum"."mail_outbox_status" AS ENUM('pending', 'sent', 'discarded');--> statement-breakpoint
CREATE TYPE "museum"."mfa_recovery_method" AS ENUM('identity_verified_by_admin', 'offline');--> statement-breakpoint
CREATE TYPE "museum"."session_state" AS ENUM('mfa_pending', 'mfa_recovery', 'authenticated');--> statement-breakpoint
CREATE TYPE "museum"."user_role" AS ENUM('user', 'editor', 'admin');--> statement-breakpoint
CREATE TYPE "museum"."user_token_purpose" AS ENUM('verify_email', 'reset_password');--> statement-breakpoint
CREATE TABLE "museum"."admin_bootstrap" (
	"id" integer PRIMARY KEY NOT NULL,
	"first_admin_user_id" uuid,
	"claimed_at" timestamp with time zone,
	"protected_at" timestamp with time zone,
	"revision" bigint DEFAULT 0 NOT NULL,
	CONSTRAINT "admin_bootstrap_singleton" CHECK ("museum"."admin_bootstrap"."id" = 1),
	CONSTRAINT "admin_bootstrap_claim" CHECK (("museum"."admin_bootstrap"."first_admin_user_id" is null) = ("museum"."admin_bootstrap"."claimed_at" is null))
);
--> statement-breakpoint
CREATE TABLE "museum"."auth_rate_limits" (
	"action" text NOT NULL,
	"key_digest" "bytea" NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"hits" integer DEFAULT 1 NOT NULL,
	CONSTRAINT "auth_rate_limits_action_key_digest_window_start_pk" PRIMARY KEY("action","key_digest","window_start"),
	CONSTRAINT "auth_rate_limits_values" CHECK (
    char_length("museum"."auth_rate_limits"."action") between 1 and 80 and octet_length("museum"."auth_rate_limits"."key_digest") = 32
    and "museum"."auth_rate_limits"."hits" > 0 and "museum"."auth_rate_limits"."expires_at" > "museum"."auth_rate_limits"."window_start"
  )
);
--> statement-breakpoint
CREATE TABLE "museum"."mail_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"token_id" uuid NOT NULL,
	"status" "museum"."mail_outbox_status" DEFAULT 'pending' NOT NULL,
	"ciphertext" "bytea",
	"key_version" integer,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_id" uuid,
	"lease_expires_at" timestamp with time zone,
	"completed_at" timestamp with time zone,
	CONSTRAINT "mail_outbox_token_unique" UNIQUE("token_id"),
	CONSTRAINT "mail_outbox_state" CHECK (
    ("museum"."mail_outbox"."status" = 'pending' and "museum"."mail_outbox"."completed_at" is null and "museum"."mail_outbox"."ciphertext" is not null
      and "museum"."mail_outbox"."key_version" is not null and "museum"."mail_outbox"."key_version" > 0 and octet_length("museum"."mail_outbox"."ciphertext") >= 29)
    or ("museum"."mail_outbox"."status" <> 'pending' and "museum"."mail_outbox"."completed_at" is not null
      and "museum"."mail_outbox"."ciphertext" is null and "museum"."mail_outbox"."key_version" is null and "museum"."mail_outbox"."lease_id" is null)
  ),
	CONSTRAINT "mail_outbox_lease" CHECK (("museum"."mail_outbox"."lease_id" is null) = ("museum"."mail_outbox"."lease_expires_at" is null)),
	CONSTRAINT "mail_outbox_attempts_nonnegative" CHECK ("museum"."mail_outbox"."attempt_count" >= 0)
);
--> statement-breakpoint
CREATE TABLE "museum"."mfa_recovery_codes" (
	"factor_id" uuid NOT NULL,
	"digest" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "mfa_recovery_codes_factor_id_digest_pk" PRIMARY KEY("factor_id","digest"),
	CONSTRAINT "mfa_recovery_code_digest_size" CHECK (octet_length("museum"."mfa_recovery_codes"."digest") = 32),
	CONSTRAINT "mfa_recovery_code_consumed_at" CHECK ("museum"."mfa_recovery_codes"."consumed_at" >= "museum"."mfa_recovery_codes"."created_at")
);
--> statement-breakpoint
CREATE TABLE "museum"."mfa_recovery_grants" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"approved_by_user_id" uuid,
	"method" "museum"."mfa_recovery_method" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "mfa_recovery_grant_approver" CHECK (
    ("museum"."mfa_recovery_grants"."method" = 'offline' and "museum"."mfa_recovery_grants"."approved_by_user_id" is null)
    or ("museum"."mfa_recovery_grants"."method" = 'identity_verified_by_admin' and "museum"."mfa_recovery_grants"."approved_by_user_id" is not null
      and "museum"."mfa_recovery_grants"."approved_by_user_id" <> "museum"."mfa_recovery_grants"."user_id")
  ),
	CONSTRAINT "mfa_recovery_grant_lifetime" CHECK (
    "museum"."mfa_recovery_grants"."expires_at" > "museum"."mfa_recovery_grants"."created_at"
    and ("museum"."mfa_recovery_grants"."consumed_at" is null or "museum"."mfa_recovery_grants"."consumed_at" >= "museum"."mfa_recovery_grants"."created_at" and "museum"."mfa_recovery_grants"."consumed_at" < "museum"."mfa_recovery_grants"."expires_at")
    and ("museum"."mfa_recovery_grants"."revoked_at" is null or "museum"."mfa_recovery_grants"."revoked_at" >= "museum"."mfa_recovery_grants"."created_at")
    and ("museum"."mfa_recovery_grants"."consumed_at" is null or "museum"."mfa_recovery_grants"."revoked_at" is null)
  )
);
--> statement-breakpoint
CREATE TABLE "museum"."mfa_totp" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	"key_version" integer NOT NULL,
	"confirmed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_used_step" bigint NOT NULL,
	CONSTRAINT "mfa_totp_user_unique" UNIQUE("user_id"),
	CONSTRAINT "mfa_totp_secret_envelope" CHECK ("museum"."mfa_totp"."key_version" > 0 and octet_length("museum"."mfa_totp"."ciphertext") >= 29),
	CONSTRAINT "mfa_totp_step_nonnegative" CHECK ("museum"."mfa_totp"."last_used_step" >= 0)
);
--> statement-breakpoint
CREATE TABLE "museum"."mfa_totp_enrollments" (
	"user_id" uuid PRIMARY KEY NOT NULL,
	"session_id" uuid NOT NULL,
	"ciphertext" "bytea" NOT NULL,
	"key_version" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "mfa_totp_enrollment_envelope" CHECK ("museum"."mfa_totp_enrollments"."key_version" > 0 and octet_length("museum"."mfa_totp_enrollments"."ciphertext") >= 29),
	CONSTRAINT "mfa_totp_enrollment_lifetime" CHECK ("museum"."mfa_totp_enrollments"."expires_at" > "museum"."mfa_totp_enrollments"."created_at")
);
--> statement-breakpoint
CREATE TABLE "museum"."security_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"event_type" text NOT NULL,
	"outcome" text NOT NULL,
	"actor_user_id" uuid,
	"target_user_id" uuid,
	"request_id" text,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "security_events_type_length" CHECK (char_length("museum"."security_events"."event_type") between 1 and 80),
	CONSTRAINT "security_events_outcome" CHECK ("museum"."security_events"."outcome" in ('success', 'denied', 'failure')),
	CONSTRAINT "security_events_metadata" CHECK (jsonb_typeof("museum"."security_events"."metadata") = 'object')
);
--> statement-breakpoint
CREATE TABLE "museum"."sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"digest" "bytea" NOT NULL,
	"state" "museum"."session_state" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"mfa_verified_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "sessions_digest_unique" UNIQUE("digest"),
	CONSTRAINT "sessions_id_user_unique" UNIQUE("id","user_id"),
	CONSTRAINT "sessions_digest_size" CHECK (octet_length("museum"."sessions"."digest") = 32),
	CONSTRAINT "sessions_lifetime" CHECK (
    "museum"."sessions"."expires_at" > "museum"."sessions"."created_at"
    and "museum"."sessions"."last_seen_at" >= "museum"."sessions"."created_at" and "museum"."sessions"."last_seen_at" < "museum"."sessions"."expires_at"
    and ("museum"."sessions"."revoked_at" is null or "museum"."sessions"."revoked_at" >= "museum"."sessions"."created_at")
    and ("museum"."sessions"."mfa_verified_at" is null or
      ("museum"."sessions"."state" = 'authenticated' and "museum"."sessions"."mfa_verified_at" >= "museum"."sessions"."created_at"
        and "museum"."sessions"."mfa_verified_at" < "museum"."sessions"."expires_at"))
  )
);
--> statement-breakpoint
CREATE TABLE "museum"."user_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"purpose" "museum"."user_token_purpose" NOT NULL,
	"digest" "bytea" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "user_tokens_digest_unique" UNIQUE("digest"),
	CONSTRAINT "user_tokens_digest_size" CHECK (octet_length("museum"."user_tokens"."digest") = 32),
	CONSTRAINT "user_tokens_lifetime" CHECK (
    "museum"."user_tokens"."expires_at" > "museum"."user_tokens"."created_at"
    and ("museum"."user_tokens"."consumed_at" is null or "museum"."user_tokens"."consumed_at" >= "museum"."user_tokens"."created_at" and "museum"."user_tokens"."consumed_at" < "museum"."user_tokens"."expires_at")
    and ("museum"."user_tokens"."revoked_at" is null or "museum"."user_tokens"."revoked_at" >= "museum"."user_tokens"."created_at")
    and ("museum"."user_tokens"."consumed_at" is null or "museum"."user_tokens"."revoked_at" is null)
  )
);
--> statement-breakpoint
CREATE TABLE "museum"."users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"email" text NOT NULL,
	"email_key" text GENERATED ALWAYS AS (lower(btrim("email"))) STORED NOT NULL,
	"display_name" text,
	"role" "museum"."user_role" DEFAULT 'user' NOT NULL,
	"password_hash" text,
	"email_verified_at" timestamp with time zone,
	"blocked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_email_key_unique" UNIQUE("email_key"),
	CONSTRAINT "users_email_length" CHECK ("museum"."users"."email" = btrim("museum"."users"."email") and octet_length("museum"."users"."email") between 3 and 254),
	CONSTRAINT "users_email_no_whitespace_or_controls" CHECK ("museum"."users"."email" COLLATE "C" !~ U&'[\0001-\0020\007F-\009F\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]'),
	CONSTRAINT "users_display_name_length" CHECK ("museum"."users"."display_name" = btrim("museum"."users"."display_name") and char_length("museum"."users"."display_name") between 1 and 80),
	CONSTRAINT "users_activation_state" CHECK (
    ("museum"."users"."email_verified_at" is null and "museum"."users"."password_hash" is null and "museum"."users"."role" = 'user')
    or ("museum"."users"."email_verified_at" is not null and "museum"."users"."password_hash" is not null
      and "museum"."users"."password_hash" <> '' and "museum"."users"."display_name" is not null)
  )
);
--> statement-breakpoint
ALTER TABLE "museum"."mail_outbox" ADD CONSTRAINT "mail_outbox_token_id_user_tokens_id_fk" FOREIGN KEY ("token_id") REFERENCES "museum"."user_tokens"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "museum"."mfa_recovery_codes" ADD CONSTRAINT "mfa_recovery_codes_factor_id_mfa_totp_id_fk" FOREIGN KEY ("factor_id") REFERENCES "museum"."mfa_totp"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "museum"."mfa_recovery_grants" ADD CONSTRAINT "mfa_recovery_grants_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "museum"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "museum"."mfa_recovery_grants" ADD CONSTRAINT "mfa_recovery_grants_approved_by_user_id_users_id_fk" FOREIGN KEY ("approved_by_user_id") REFERENCES "museum"."users"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "museum"."mfa_totp" ADD CONSTRAINT "mfa_totp_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "museum"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "museum"."mfa_totp_enrollments" ADD CONSTRAINT "mfa_totp_enrollment_session_user_fk" FOREIGN KEY ("session_id","user_id") REFERENCES "museum"."sessions"("id","user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "museum"."security_events" ADD CONSTRAINT "security_events_actor_user_id_users_id_fk" FOREIGN KEY ("actor_user_id") REFERENCES "museum"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "museum"."security_events" ADD CONSTRAINT "security_events_target_user_id_users_id_fk" FOREIGN KEY ("target_user_id") REFERENCES "museum"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "museum"."sessions" ADD CONSTRAINT "sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "museum"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "museum"."user_tokens" ADD CONSTRAINT "user_tokens_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "museum"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "auth_rate_limits_expiry_idx" ON "museum"."auth_rate_limits" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "mail_outbox_pending_idx" ON "museum"."mail_outbox" USING btree ("next_attempt_at","id") WHERE "museum"."mail_outbox"."status" = 'pending';--> statement-breakpoint
CREATE UNIQUE INDEX "mfa_recovery_grants_one_open_idx" ON "museum"."mfa_recovery_grants" USING btree ("user_id") WHERE "museum"."mfa_recovery_grants"."consumed_at" is null and "museum"."mfa_recovery_grants"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX "mfa_recovery_grants_user_idx" ON "museum"."mfa_recovery_grants" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "mfa_recovery_grants_approver_idx" ON "museum"."mfa_recovery_grants" USING btree ("approved_by_user_id");--> statement-breakpoint
CREATE INDEX "mfa_recovery_grants_expiry_idx" ON "museum"."mfa_recovery_grants" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "mfa_totp_enrollment_session_idx" ON "museum"."mfa_totp_enrollments" USING btree ("session_id","user_id");--> statement-breakpoint
CREATE INDEX "mfa_totp_enrollment_expiry_idx" ON "museum"."mfa_totp_enrollments" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "security_events_time_idx" ON "museum"."security_events" USING btree ("occurred_at","id");--> statement-breakpoint
CREATE INDEX "security_events_target_time_idx" ON "museum"."security_events" USING btree ("target_user_id","occurred_at");--> statement-breakpoint
CREATE INDEX "security_events_actor_idx" ON "museum"."security_events" USING btree ("actor_user_id");--> statement-breakpoint
CREATE INDEX "sessions_user_active_idx" ON "museum"."sessions" USING btree ("user_id","created_at") WHERE "museum"."sessions"."revoked_at" is null;--> statement-breakpoint
CREATE INDEX "sessions_expiry_idx" ON "museum"."sessions" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "user_tokens_user_purpose_idx" ON "museum"."user_tokens" USING btree ("user_id","purpose");--> statement-breakpoint
CREATE INDEX "user_tokens_expiry_idx" ON "museum"."user_tokens" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "users_created_id_idx" ON "museum"."users" USING btree ("created_at","id");
--> statement-breakpoint
INSERT INTO museum.admin_bootstrap (id) VALUES (1);
--> statement-breakpoint
-- Application code must still claim a credential with a conditional UPDATE and use it
-- in the same transaction. The trigger prevents rewriting a consumed credential.
CREATE FUNCTION museum.reject_repeated_consumption() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.consumed_at IS NOT NULL THEN
    RAISE EXCEPTION 'Credential was already consumed' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER user_tokens_consume_once
BEFORE UPDATE OF consumed_at ON museum.user_tokens
FOR EACH ROW EXECUTE FUNCTION museum.reject_repeated_consumption();
--> statement-breakpoint
CREATE TRIGGER mfa_recovery_codes_consume_once
BEFORE UPDATE OF consumed_at ON museum.mfa_recovery_codes
FOR EACH ROW EXECUTE FUNCTION museum.reject_repeated_consumption();
--> statement-breakpoint
CREATE TRIGGER mfa_recovery_grants_consume_once
BEFORE UPDATE OF consumed_at ON museum.mfa_recovery_grants
FOR EACH ROW EXECUTE FUNCTION museum.reject_repeated_consumption();
--> statement-breakpoint
CREATE FUNCTION museum.keep_session_revocation() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
    RAISE EXCEPTION 'Session revocation cannot be changed'
      USING ERRCODE = '23514', CONSTRAINT = 'sessions_revocation_terminal';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER sessions_keep_revocation
BEFORE UPDATE OF revoked_at ON museum.sessions
FOR EACH ROW EXECUTE FUNCTION museum.keep_session_revocation();
--> statement-breakpoint
CREATE FUNCTION museum.require_new_totp_step() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.last_used_step <= OLD.last_used_step THEN
    RAISE EXCEPTION 'TOTP time step must advance' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER mfa_totp_step_once
BEFORE UPDATE OF last_used_step ON museum.mfa_totp
FOR EACH ROW EXECUTE FUNCTION museum.require_new_totp_step();
--> statement-breakpoint
CREATE FUNCTION museum.protect_last_admin() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  protection_started_at timestamptz;
  has_admin boolean;
BEGIN
  IF TG_TABLE_NAME = 'users' THEN
    IF TG_OP = 'INSERT' AND NEW.role <> 'admin' THEN RETURN NULL; END IF;
    IF TG_OP = 'DELETE' AND OLD.role <> 'admin' THEN RETURN NULL; END IF;
    IF TG_OP = 'UPDATE' AND OLD.role <> 'admin' AND NEW.role <> 'admin' THEN RETURN NULL; END IF;
  END IF;

  -- All eligibility changes serialize on the same row. Updating its version also
  -- prevents a transaction with a stale repeatable-read snapshot from committing.
  UPDATE museum.admin_bootstrap
    SET revision = revision + 1
    WHERE id = 1
    RETURNING protected_at INTO protection_started_at;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Administrator bootstrap state is missing' USING ERRCODE = '23514';
  END IF;

  SELECT EXISTS (
    SELECT 1
    FROM museum.users AS u
    JOIN museum.mfa_totp AS factor ON factor.user_id = u.id
    WHERE u.role = 'admin' AND u.email_verified_at IS NOT NULL AND u.blocked_at IS NULL
      AND u.password_hash IS NOT NULL
  ) INTO has_admin;

  IF has_admin AND protection_started_at IS NULL THEN
    UPDATE museum.admin_bootstrap SET protected_at = now() WHERE id = 1;
  ELSIF NOT has_admin AND protection_started_at IS NOT NULL THEN
    RAISE EXCEPTION 'At least one active administrator with confirmed MFA is required'
      USING ERRCODE = '23514', CONSTRAINT = 'last_active_admin';
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER users_protect_last_admin
AFTER INSERT OR UPDATE OF role, blocked_at, email_verified_at, password_hash OR DELETE ON museum.users
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION museum.protect_last_admin();
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER mfa_totp_protect_last_admin
AFTER INSERT OR UPDATE OF user_id OR DELETE ON museum.mfa_totp
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION museum.protect_last_admin();
