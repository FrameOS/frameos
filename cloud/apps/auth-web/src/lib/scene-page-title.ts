import { storeCategories } from "./categories";

// The <title> of a scene's store page (/s/<slug>) when anyone may see it: its
// name first, then what it is, so a search result or a browser tab says more
// than "Calendar". A layout's shelf says it is one; a scene that needs a fast
// screen (sceneNeeds.ts `fast`) is for LCDs, every other one fits e-paper too.
// Private and pulled scenes never get here: they keep the default title so a
// name cannot be probed (generateMetadata in app/s/[slug]/page.tsx).
export function scenePageTitle(scene: {
  name: string;
  category: string | null;
  needs: readonly string[] | null;
}): string {
  const shelf = storeCategories.find((category) => category.slug === scene.category);
  const kind = shelf?.kind === "layout" ? "layout" : "scene";
  const screens = scene.needs?.includes("fast") ? "LCD frames" : "e-paper and LCD frames";
  return `${scene.name}: a FrameOS ${kind} for ${screens}`;
}
