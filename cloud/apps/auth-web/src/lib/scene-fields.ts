// "Fields declared once" (docs/scene-apps.md) for a runtime from before
// 2026.12.3, which does not give a JS app's config.json field the scene's
// field of the same name by itself: a state node and an edge for each such
// field. The backend's lower_scene_fields (app/utils/scene_app.py) is the
// same rule; docs/scene-app-fixtures.json (`fields`) pins both.
import { parseAppConfig } from "../../../../../frontend/src/utils/sceneAccess";

type JsonObject = Record<string, unknown>;

function record(value: unknown): JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as JsonObject) : null;
}

function configFieldNames(sources: JsonObject): string[] {
  const config = parseAppConfig(sources["config.json"]);
  const fields = config?.fields;
  const names: string[] = [];
  for (const field of Array.isArray(fields) ? fields : []) {
    const name = record(field)?.name;
    if (typeof name === "string" && name && !names.includes(name)) {
      names.push(name);
    }
  }
  return names;
}

function coordinate(position: unknown, axis: "x" | "y"): number {
  const value = record(position)?.[axis];
  return typeof value === "number" ? value : 0;
}

/** `scene` (a graph: expand a scene that is one app first) with the state
 * nodes and edges an older runtime needs; a new object when anything is
 * added, the scene as it is otherwise. */
export function lowerSceneFields<T>(scene: T): T {
  const sceneRecord = record(scene);
  const nodes = sceneRecord?.nodes;
  if (!sceneRecord || !Array.isArray(nodes)) {
    return scene;
  }
  const edges = Array.isArray(sceneRecord.edges) ? (sceneRecord.edges as unknown[]) : [];
  const apps = record(sceneRecord.apps) ?? {};
  const sceneFields = new Set<string>();
  for (const field of Array.isArray(sceneRecord.fields) ? sceneRecord.fields : []) {
    const name = record(field)?.name;
    if (typeof name === "string") {
      sceneFields.add(name);
    }
  }
  if (sceneFields.size === 0) {
    return scene;
  }
  const addedNodes: JsonObject[] = [];
  const addedEdges: JsonObject[] = [];
  for (const node of nodes) {
    const nodeRecord = record(node);
    if (!nodeRecord || nodeRecord.type !== "app" || typeof nodeRecord.id !== "string") {
      continue;
    }
    const data = record(nodeRecord.data) ?? {};
    const keyword = data.keyword;
    const app = typeof keyword === "string" ? record(apps[keyword]) : null;
    const sources = record(app?.sources);
    if (!sources) {
      continue;
    }
    const config = record(data.config) ?? {};
    const nodeId = nodeRecord.id;
    const wired = new Set(
      edges.map((edge) => record(edge)).filter((edge) => edge?.target === nodeId).map((edge) => edge?.targetHandle),
    );
    let index = 0;
    for (const name of configFieldNames(sources)) {
      if (name in config || wired.has(`fieldInput/${name}`) || !sceneFields.has(name)) {
        continue;
      }
      const stateId = `${nodeId}-field-${name}`;
      addedNodes.push({
        id: stateId,
        type: "state",
        position: {
          x: coordinate(nodeRecord.position, "x") - 250,
          y: coordinate(nodeRecord.position, "y") + 80 * index,
        },
        data: { keyword: name },
      });
      addedEdges.push({
        id: `${stateId}-edge`,
        type: "codeNodeEdge",
        source: stateId,
        sourceHandle: "fieldOutput",
        target: nodeId,
        targetHandle: `fieldInput/${name}`,
      });
      index += 1;
    }
  }
  if (addedNodes.length === 0) {
    return scene;
  }
  return { ...sceneRecord, nodes: [...nodes, ...addedNodes], edges: [...edges, ...addedEdges] } as T;
}
