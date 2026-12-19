"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { getStoreCategory } from "../lib/categories";
import { formatDate } from "../lib/format";
import {
  keyFlagNamespace,
  knownSceneAccessFlags,
  sceneAccessTags,
  settingsKeyTitle,
} from "../../../../../frontend/src/utils/sceneAccess";
import type { InstallableFrame } from "./InstallOnFrameBox";
import { ReportSceneButton } from "./ReportSceneButton";
import { SceneCategoryEditor } from "./SceneCategoryEditor";
import { SceneDescriptionEditor } from "./SceneDescriptionEditor";
import { SceneFrameosVersionEditor } from "./SceneFrameosVersionEditor";
import { SceneImageGallery } from "./SceneImageGallery";
import { SceneMarkdown } from "./SceneMarkdown";
import { ShareLinkControls } from "./ShareLinkControls";
import { StoreSceneActions } from "./StoreSceneActions";
import { PublisherBadge } from "../../../../../frontend/src/components/PublisherBadge";
import { SceneIcon } from "../../../../../frontend/src/components/SceneIcon";
import type { PublisherBadgeKind } from "../../../../../frontend/src/utils/publisherBadge";

/** The listing a version records (and the workspace drafts): plain JSON. */
export type SceneListingData = {
  category: string | null;
  description: string | null;
  frameosVersion: string | null;
  tags: string[];
};

/** The store scene as the Info panel shows it: plain JSON (ISO dates), so
 * the server page can hand it to the client-side editor modal as-is. The
 * listing fields here are the latest version's. */
export type SceneInfoScene = SceneListingData & {
  id: string;
  slug: string;
  name: string;
  accountId: string;
  publisher: string | null;
  /** The mark the publisher wears (publisherBadge.ts), null for none. */
  publisherBadge?: PublisherBadgeKind | null | undefined;
  downloadCount: number;
  /** ISO timestamp. */
  updatedAt: string;
  visibility: string;
  status: string;
  pulledReason: string | null;
  riskFlags: string[];
  latestVersion: number;
  /** The latest version's icon (docs/scene-icons.md), null for none. */
  icon: string | null;
};

export type SceneInfoVersion = {
  version: number;
  /** ISO timestamp. */
  createdAt: string;
  frameosVersion: string | null;
  /** The publisher's one-line "what changed" note, null without one. */
  message: string | null;
  sizeBytes: number;
  sha256: string;
  /** ISO timestamp when unpublished (yanked), null otherwise. */
  yankedAt: string | null;
  /** The listing this version shows (its own, or the latest for versions
   * published before listings were recorded). */
  listing: SceneListingData;
  /** The version's image digests in order; the first is the cover. */
  images: string[];
};

/** Everything the Info panel needs, prepared once by the scene page and
 * shared by the page's own full-width rendering and the editor's column. */
export type SceneInfoData = {
  scene: SceneInfoScene;
  versions: SceneInfoVersion[];
  /** The latest version's image digests in order; the first is the cover. */
  images: string[];
  isOwner: boolean;
  isAdmin: boolean;
  signedIn: boolean;
  /** Share token for private scenes; travels with every link. */
  share?: string | undefined;
  /** The scene page's absolute URL (share token included) — the bar's
   * Install dialog's self-hosted link. */
  pageUrl: string;
  /** The signed-in visitor's cloud frames, or null when "Install on a
   * frame" is not offered (signed out, pulled scene); the Install dialog. */
  installableFrames: InstallableFrame[] | null;
  /** The workspace URL for a frame id, minus the id (…/frames/). */
  framesUrl: string;
};

/** The owner's draft, as the workspace holds it: the listing and images
 * shown are these, and edits go back through the callbacks — published by
 * the bar's Save, like the diagram. */
export type SceneInfoDraft = {
  listing: SceneListingData;
  images: string[];
  onListingChange: (changes: Partial<SceneListingData>) => void;
  onImagesChange: (images: string[]) => void;
  /** The scene the editor shows becomes a layout, or a normal scene. */
  onIsLayoutChange?: ((isLayout: boolean) => void) | undefined;
};

export type SceneInfoPanelProps = SceneInfoData & {
  /** What heads the column: the workspace's scene name with its rename
   * pencil. */
  heading?: ReactNode;
  /** The listing and images to show instead of the latest version's (a
   * pinned version, or the owner's draft). */
  shown?: { listing: SceneListingData; images: string[] } | undefined;
  /** Owner editing: the draft the editors write into. */
  draft?: SceneInfoDraft | undefined;
  /** The scene the editor shows is a layout; undefined until its scenes have loaded. */
  isLayout?: boolean | undefined;
  /** Why this scene cannot be a layout, null when it can. */
  layoutProblem?: string | null | undefined;
  /** The icon to show (the scenes the workspace holds, which follow the
   * draft); the latest version's when left out. */
  icon?: string | null | undefined;
};

// Everything the scene page says about a scene, top to bottom: its name
// (the heading) and the publisher line, the description, the images, the
// facts (category, the FrameOS it needs, and for the owner its visibility),
// the notices, the owner's sharing link, and the owner's actions. In the
// owner's draft each fact is its own edit button, in place. Installing lives
// in the bar's Install dialog, the versions in the bar's version dropdown and
// its "Manage versions…" dialog. The workspace's Info column.
export function SceneInfoPanel({
  scene,
  images: latestImages,
  isOwner,
  isAdmin,
  signedIn,
  share,
  pageUrl,
  heading,
  shown,
  draft,
  isLayout,
  layoutProblem,
  icon: shownIcon,
}: SceneInfoPanelProps) {
  const isPrivate = scene.visibility !== "public";
  const isActive = scene.status === "active";
  const isPulled = scene.status === "pulled";
  const editing = draft !== undefined && isOwner && isActive;
  const listing: SceneListingData = draft?.listing ?? shown?.listing ?? scene;
  const images = draft?.images ?? shown?.images ?? latestImages;
  const icon = shownIcon === undefined ? scene.icon : shownIcon;

  // Tags stay in the listing (and the database) but are not shown or
  // edited here any more (2026.10); the category is.
  const categoryTitle = listing.category
    ? (getStoreCategory(listing.category)?.title ?? listing.category)
    : null;
  const visibility = isPulled
    ? "Pulled by moderation"
    : !isPrivate
      ? "Public in the store"
      : share
        ? "Private, shared by link"
        : "Private, only you";
  const showCategory = categoryTitle !== null || editing;
  const showVersion = listing.frameosVersion !== null || editing;
  const canSetType = editing && draft.onIsLayoutChange !== undefined;
  const showType = isLayout !== undefined && (canSetType || isLayout);
  // The API keys the scene's apps read (key:<namespace> risk flags).
  const keyTitles = knownSceneAccessFlags(scene.riskFlags)
    .map((flag) => keyFlagNamespace(flag))
    .filter((namespace): namespace is string => namespace !== null)
    .map((namespace) => settingsKeyTitle(namespace));
  // What the scene asks of the frame, as the store's cards tag it ("writes
  // files", "changes the frame", …): a fact of the scene, so it is a row of
  // the facts, where the store's red tags are found again.
  const permissionTags = sceneAccessTags(knownSceneAccessFlags(scene.riskFlags));

  return (
    <div className="scene-info scene-info--panel">
      <header className="scene-info__header">
        {heading ? (
          <h1 className="scene-info__heading">
            {icon ? <SceneIcon className="scene-icon scene-icon--inline" path={icon} /> : null}
            {heading}
          </h1>
        ) : null}
        <p className="copy scene-info__byline">
          by{" "}
          <Link href={`/publishers/${scene.accountId}`}>{scene.publisher ?? "FrameOS user"}</Link>{" "}
          {scene.publisherBadge ? <PublisherBadge kind={scene.publisherBadge} /> : null}{" "}
          · {scene.downloadCount} download
          {scene.downloadCount === 1 ? "" : "s"} · updated {formatDate(new Date(scene.updatedAt))}
        </p>
      </header>

      {isPulled ? (
        <div className="notice notice-error" role="alert">
          <span className="pill pill-warning">Pulled</span> This scene was pulled by moderation
          and is hidden from the store
          {scene.pulledReason ? `: ${scene.pulledReason}` : "."}
          {isOwner || isAdmin
            ? " Only you and moderators can open this page. It cannot be edited, installed or made visible while it is pulled."
            : ""}
        </div>
      ) : null}

      {/* The description reads right under the title; ph-no-capture keeps
          the scene's own text (and the gallery's image URLs below) out of
          autocapture labels and attributes. */}
      <div className="section-block ph-no-capture">
        <div className="stack">
          {editing ? (
            <SceneDescriptionEditor
              description={listing.description}
              key={listing.description ?? ""}
              onChange={(description) => draft.onListingChange({ description })}
            />
          ) : (
            <SceneMarkdown description={listing.description} />
          )}
        </div>
      </div>
      {/* ph-no-capture travels with the gallery too. A pulled scene is
          frozen server-side, so the owner gets no add/remove controls on
          it rather than failing ones. */}
      <SceneImageGallery
        canEdit={editing}
        icon={icon}
        images={images}
        onChange={editing ? draft.onImagesChange : undefined}
        sceneId={scene.id}
        sceneName={scene.name}
        share={share}
      />

      {showCategory || showVersion || showType || isOwner || permissionTags.length > 0 ? (
        <dl className="scene-facts">
          {permissionTags.length > 0 ? (
            <div className="scene-facts__row">
              <dt>Permissions</dt>
              <dd>
                <span className="tag-list">
                  {permissionTags.map((tag) => (
                    <span className="risk-badge" key={tag.key} title={tag.description}>
                      {tag.label}
                    </span>
                  ))}
                </span>
              </dd>
            </div>
          ) : null}
          {showType ? (
            <div className="scene-facts__row">
              <dt>Type</dt>
              <dd>
                {canSetType ? (
                  <span className="tag-editor">
                    <select
                      aria-label="Scene type"
                      className="tag-editor__select"
                      onChange={(event) => draft.onIsLayoutChange?.(event.target.value === "layout")}
                      value={isLayout ? "layout" : "scene"}
                    >
                      <option value="scene">Normal scene</option>
                      <option disabled={!isLayout && !!layoutProblem} value="layout">
                        Layout
                      </option>
                    </select>
                    {layoutProblem ? <small className="scene-facts__hint">{layoutProblem}</small> : null}
                  </span>
                ) : (
                  "Layout"
                )}
              </dd>
            </div>
          ) : null}
          {showCategory ? (
            <div className="scene-facts__row">
              <dt>Category</dt>
              <dd>
                {editing ? (
                  <SceneCategoryEditor
                    category={listing.category}
                    key={listing.category ?? ""}
                    layout={isLayout === true}
                    onChange={(category) => draft.onListingChange({ category })}
                  />
                ) : (
                  <Link
                    className="tag-pill tag-pill--category"
                    href={`/?category=${encodeURIComponent(listing.category ?? "")}`}
                  >
                    {categoryTitle}
                  </Link>
                )}
              </dd>
            </div>
          ) : null}
          {showVersion ? (
            <div className="scene-facts__row">
              <dt>FrameOS</dt>
              <dd>
                {editing ? (
                  <SceneFrameosVersionEditor
                    frameosVersion={listing.frameosVersion}
                    key={listing.frameosVersion ?? ""}
                    onChange={(frameosVersion) => draft.onListingChange({ frameosVersion })}
                  />
                ) : (
                  `${listing.frameosVersion} or newer`
                )}
              </dd>
            </div>
          ) : null}
          {isOwner ? (
            <div className="scene-facts__row">
              <dt>Visibility</dt>
              <dd>{visibility}</dd>
            </div>
          ) : null}
        </dl>
      ) : null}

      {isPrivate && isActive && !isOwner ? (
        <p className="copy scene-info__note">
          This scene is private: you are viewing it through a sharing link.
        </p>
      ) : null}
      {scene.riskFlags.includes("shell") ? (
        <p className="notice notice-error" role="alert">
          This scene configures apps or custom code that run shell commands on the frame. Only
          install it if you trust the publisher, and review the scene after installing, before
          deploying it.
        </p>
      ) : null}
      {scene.riskFlags.includes("files") ? (
        <p className="notice notice-error" role="alert">
          This scene can read any file on the frame, outside the assets folder too. Installing it
          allows that.
        </p>
      ) : scene.riskFlags.includes("assets") ? (
        <p className="notice">
          This scene reads the frame&apos;s assets folder: uploaded photos, fonts and what other
          scenes saved there. Installing it allows that.
        </p>
      ) : null}
      {scene.riskFlags.includes("assets-write") ? (
        <p className="notice notice-error" role="alert">
          This scene writes and deletes files in the frame&apos;s assets folder, where your
          uploaded photos and other scenes&apos; files are. Installing it allows that.
        </p>
      ) : null}
      {scene.riskFlags.includes("frame") ? (
        <p className="notice notice-error" role="alert">
          This scene can change the frame&apos;s Wi-Fi, rotation and scale, restart or reboot it,
          and run its console commands on an ESP32, as the frame&apos;s settings on its screen can.
          Installing it allows that.
        </p>
      ) : null}
      {scene.riskFlags.includes("code") ? (
        <p className="notice notice-error" role="alert">
          This scene can read the code and the settings of every scene on the frame (API keys set
          in their apps included), change them and add scenes, and ask the frame&apos;s control
          plane&apos;s AI to write scenes. Installing it allows that.
        </p>
      ) : null}
      {scene.riskFlags.includes("microphone") ? (
        <p className="notice notice-error" role="alert">
          This scene can record what the frame&apos;s microphone hears into a file on the frame.
          The frame shows its recording mark while it does. Installing it allows that.
        </p>
      ) : null}
      {keyTitles.length > 0 ? (
        <p className="notice">
          This scene&apos;s apps read these keys from the frame&apos;s settings:{" "}
          {keyTitles.join(", ")}.
        </p>
      ) : null}

      {isOwner && isPrivate && isActive ? (
        <section aria-label="Sharing" className="scene-info__section">
          <h2 className="scene-info__section-title">Sharing link</h2>
          <ShareLinkControls sceneId={scene.id} shareUrl={share ? pageUrl : null} />
        </section>
      ) : null}

      {isOwner ? (
        <div className="scene-info__owner-actions">
          <StoreSceneActions
            name={scene.name}
            sceneId={scene.id}
            status={scene.status}
            visibility={scene.visibility}
          />
        </div>
      ) : scene.visibility === "public" && isActive ? (
        <div className="button-row">
          <ReportSceneButton sceneId={scene.id} signedIn={signedIn} />
        </div>
      ) : null}
    </div>
  );
}
