-- Organizations, projects and shared frames (docs/cloud-frames.md "Projects
-- and sharing"). Until now a frame belonged to one account and nobody else
-- could open it.
--
--   organizations        — who owns frames. One owner account: its plan, its
--                          quota and its service keys are the frames'. Every
--                          account has one `personal` organization, made the
--                          first time it needs one.
--   organization_members — who is IN an organization: the owner (role
--                          `owner`) and whoever accepted an invitation (role
--                          `member`). A member uses every frame of every
--                          project, the ones added later included.
--   projects             — a folder of frames inside an organization. It
--                          groups; it shares nothing.
--   frames.project_id    — the folder a frame is in. frames.account_id stays
--                          and keeps its meaning (the owner: who pays, whose
--                          keys), now also the organization's owner.
--   frame_shares         — a GUEST on one frame: somebody outside the
--                          organization who may use that frame and sees
--                          nothing else of it.
--   invitations          — a link the owner sends by hand. Single use, kept
--                          as a hash; `member` joins the organization,
--                          `guest` is put on the frames of invitation_frames.
--                          No address is stored: the cloud mails nothing.

CREATE TABLE "organizations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "name" text NOT NULL,
  "owner_account_id" uuid NOT NULL REFERENCES "accounts"("id") ON DELETE CASCADE,
  "personal" boolean DEFAULT false NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE INDEX "organizations_owner_idx" ON "organizations" ("owner_account_id");
-- One personal organization an account: what makes "find it or make it" safe
-- when two requests of a new account race.
CREATE UNIQUE INDEX "organizations_personal_owner_unique" ON "organizations" ("owner_account_id") WHERE "personal";

CREATE TABLE "organization_members" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "account_id" uuid NOT NULL REFERENCES "accounts"("id") ON DELETE CASCADE,
  "role" text DEFAULT 'member' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX "organization_members_organization_account_unique" ON "organization_members" ("organization_id", "account_id");
CREATE INDEX "organization_members_account_idx" ON "organization_members" ("account_id");

CREATE TABLE "projects" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "organization_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "name" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE INDEX "projects_organization_idx" ON "projects" ("organization_id", "created_at");

-- No ON DELETE action on purpose: a project with frames in it is not
-- deleted, by the route or by a mistake. (An account's deletion removes its
-- frames through frames.account_id in the same statement, so the check, made
-- at the statement's end, finds nothing left.)
ALTER TABLE "frames" ADD COLUMN "project_id" uuid REFERENCES "projects"("id");
CREATE INDEX "frames_project_idx" ON "frames" ("project_id");

-- The project a claim token's frames are put in. NULL: the owner's first.
ALTER TABLE "frame_enrollment_tokens" ADD COLUMN "project_id" uuid REFERENCES "projects"("id") ON DELETE SET NULL;
CREATE INDEX "frame_enrollment_tokens_project_idx" ON "frame_enrollment_tokens" ("project_id") WHERE "project_id" IS NOT NULL;

-- Who minted a claim token when that is not the account it is filed under: a
-- member adding a frame to the owner's organization. A member who is taken
-- out, or whose account goes, takes the tokens they made along.
ALTER TABLE "frame_enrollment_tokens" ADD COLUMN "minted_by_account_id" uuid REFERENCES "accounts"("id") ON DELETE CASCADE;
CREATE INDEX "frame_enrollment_tokens_minted_by_idx" ON "frame_enrollment_tokens" ("minted_by_account_id") WHERE "minted_by_account_id" IS NOT NULL;

CREATE TABLE "frame_shares" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "frame_id" uuid NOT NULL REFERENCES "frames"("id") ON DELETE CASCADE,
  "account_id" uuid NOT NULL REFERENCES "accounts"("id") ON DELETE CASCADE,
  "invited_by_account_id" uuid REFERENCES "accounts"("id") ON DELETE SET NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX "frame_shares_frame_account_unique" ON "frame_shares" ("frame_id", "account_id");
CREATE INDEX "frame_shares_account_idx" ON "frame_shares" ("account_id");
CREATE INDEX "frame_shares_invited_by_idx" ON "frame_shares" ("invited_by_account_id") WHERE "invited_by_account_id" IS NOT NULL;

CREATE TABLE "invitations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "token_hash" text NOT NULL,
  "organization_id" uuid NOT NULL REFERENCES "organizations"("id") ON DELETE CASCADE,
  "kind" text NOT NULL,
  "created_by_account_id" uuid NOT NULL REFERENCES "accounts"("id") ON DELETE CASCADE,
  "expires_at" timestamp with time zone NOT NULL,
  "accepted_at" timestamp with time zone,
  "accepted_by_account_id" uuid REFERENCES "accounts"("id") ON DELETE SET NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);

CREATE UNIQUE INDEX "invitations_token_hash_unique" ON "invitations" ("token_hash");
CREATE INDEX "invitations_organization_idx" ON "invitations" ("organization_id");
CREATE INDEX "invitations_created_by_idx" ON "invitations" ("created_by_account_id");
CREATE INDEX "invitations_accepted_by_idx" ON "invitations" ("accepted_by_account_id") WHERE "accepted_by_account_id" IS NOT NULL;

CREATE TABLE "invitation_frames" (
  "invitation_id" uuid NOT NULL REFERENCES "invitations"("id") ON DELETE CASCADE,
  "frame_id" uuid NOT NULL REFERENCES "frames"("id") ON DELETE CASCADE,
  CONSTRAINT "invitation_frames_pkey" PRIMARY KEY ("invitation_id", "frame_id")
);

CREATE INDEX "invitation_frames_frame_idx" ON "invitation_frames" ("frame_id");

-- An account's own organization and the first project in it, made if they
-- are not there: the one place that makes them (projects.ts calls it too).
-- NULL for an account that does not exist.
CREATE FUNCTION "frameos_personal_project"("owner" uuid) RETURNS uuid
LANGUAGE plpgsql AS $$
DECLARE
  org uuid;
  project uuid;
BEGIN
  SELECT "id" INTO org FROM "organizations"
    WHERE "owner_account_id" = owner AND "personal";
  IF org IS NULL THEN
    INSERT INTO "organizations" ("name", "owner_account_id", "personal")
      SELECT coalesce(nullif(btrim(a."display_name"), '') || '''s organization', 'My organization'), a."id", true
      FROM "accounts" a WHERE a."id" = owner
      ON CONFLICT ("owner_account_id") WHERE "personal" DO NOTHING
      RETURNING "id" INTO org;
    IF org IS NULL THEN
      -- Another request made it first, or there is no such account.
      SELECT "id" INTO org FROM "organizations"
        WHERE "owner_account_id" = owner AND "personal";
    END IF;
  END IF;
  IF org IS NULL THEN
    RETURN NULL;
  END IF;
  INSERT INTO "organization_members" ("organization_id", "account_id", "role")
    VALUES (org, owner, 'owner')
    ON CONFLICT ("organization_id", "account_id") DO NOTHING;
  -- The row lock makes two racing callers agree on one first project.
  PERFORM 1 FROM "organizations" WHERE "id" = org FOR UPDATE;
  SELECT "id" INTO project FROM "projects"
    WHERE "organization_id" = org ORDER BY "created_at", "id" LIMIT 1;
  IF project IS NULL THEN
    INSERT INTO "projects" ("organization_id", "name")
      VALUES (org, 'My frames') RETURNING "id" INTO project;
  END IF;
  RETURN project;
END
$$;

-- Every frame is in a project of an organization its account owns. A frame
-- inserted without one is put in its owner's first project; one whose
-- project and account disagree is refused, so no move or enrollment can
-- leave a frame paid for by one account inside another's organization.
CREATE FUNCTION "frames_project_guard"() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."project_id" IS NULL THEN
    NEW."project_id" := "frameos_personal_project"(NEW."account_id");
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM "projects" p
      JOIN "organizations" o ON o."id" = p."organization_id"
      WHERE p."id" = NEW."project_id" AND o."owner_account_id" = NEW."account_id"
  ) THEN
    RAISE EXCEPTION 'frame % is in a project its account does not own', NEW."id"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER "frames_project_guard"
  BEFORE INSERT OR UPDATE OF "project_id", "account_id" ON "frames"
  FOR EACH ROW EXECUTE FUNCTION "frames_project_guard"();

-- The frames there are: each account that has one gets its organization and
-- first project, and its frames go in it. Accounts without a frame get theirs
-- when they first open the workspace.
UPDATE "frames" SET "project_id" = "frameos_personal_project"("account_id") WHERE "project_id" IS NULL;
ALTER TABLE "frames" ALTER COLUMN "project_id" SET NOT NULL;

-- A private scene on a frame of another account's: only where its own author
-- put it (a guest's or a member's scene on a frame they use), and the people
-- who use a frame read a private scene it holds only where its author put it.
-- Until now nobody but a frame's owner put a scene on it, so the owner's own
-- scenes on their frames are marked; somebody else's scene there is not.
ALTER TABLE "frame_scene_assignments"
  ADD COLUMN "placed_by_author" boolean DEFAULT false NOT NULL;
UPDATE "frame_scene_assignments" AS a
  SET "placed_by_author" = true
  FROM "frames" AS f, "store_scenes" AS s
  WHERE f."id" = a."frame_id" AND s."id" = a."scene_id" AND s."account_id" = f."account_id";
