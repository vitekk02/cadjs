// One handler per operation pipeline; results are plain objects with typed arrays so they
// transfer cleanly across the worker boundary (no THREE.js).
import type {
  OpenCascadeInstance,
  TopoDS_Shape,
  TopoDS_Edge,
  TopoDS_Face,
} from "opencascade.js";
import type { BrepJSON } from "../geometry";
import type {
  Vec3,
  WorkerGeometryResult,
  WorkerBooleanResult,
  WorkerEdgeAnalysisResult,
  WorkerPreviewResult,
  WorkerSketchBrepResult,
  WorkerSketchProfilesResult,
  WorkerProcessProfileResult,
  WorkerImportResult,
  WorkerExportResult,
  WorkerEdgeLengthResult,
  WorkerEdgeDirectionResult,
  WorkerSketchWireResult,
  ExtrudeRequest,
  SweepRequest,
  LoftRequest,
  RevolveRequest,
  FilletRequest,
  ChamferRequest,
  BooleanRequest,
  EdgeAnalysisRequest,
  PreviewGeometryRequest,
  SketchToBrepRequest,
  SketchToProfilesRequest,
  ProcessProfileRequest,
  UnifyCompoundRequest,
  ImportFileRequest,
  ExportFileRequest,
  EdgeLengthRequest,
  EdgeDirectionRequest,
  SketchToWireRequest,
} from "./occ-worker-types";
import {
  brepToOCShapeHelper,
  ocShapeToBRepHelper,
  deserializeShapeHelper,
  serializeShapeHelper,
  occBrepToOCShapeHelper,
  buildPlanarFaceFromBoundaryHelper,
  buildWireFromPointsHelper,
  extrudeShapeHelper,
  sweepShapeAdvancedHelper,
  revolveShapeHelper,
  loftShapesHelper,
  booleanUnionHelper,
  booleanDifferenceHelper,
  booleanIntersectionHelper,
  filletEdgesHelper,
  chamferEdgesHelper,
  getEdgeLineSegmentsPerEdgeHelper,
  shapeToRawGeometry,
  shapeToRawEdgeSegments,
  shapeToVertexPositionsHelper,
  computeBoundingBoxCenter,
  translateShape,
  buildSketchEdgesHelper,
  buildSketchPointMap,
  transformShapeToPlaneHelper,
  detectProfileRegionsHelper,
  calculateFaceAreaHelper,
  faceToBrepWithCenterHelper,
  readSTLHelper,
  writeSTLHelper,
  readSTEPHelper,
  writeSTEPHelper,
  getEdgeLengthHelper,
  getEdgeDirectionAtMidpointHelper,
  sketchToWireHelper,
} from "../services/occ-helpers";
import {
  applyTransform,
  asFace,
  iterSubShapes,
  makePlanarFace,
  makeVec,
  makeWireFromEdge,
  makeWireFromEdges,
  withProgressRange,
} from "../services/occ-facade";
import { negateVec3 } from "../vectorHelpers";
import { debugLog } from "../config";
import { TESSELLATE_LINEAR_EDGE } from "../tolerances";

function tryOptional<T>(fn: () => T): T | undefined {
  try {
    return fn();
  } catch {
    return undefined;
  }
}

/**
 * Shared `deserialize-or-fallback` chain used by handleExtrude, handleSweep,
 * handleRevolve, handleProcessProfile, etc.
 */
function restoreCleanFace(
  oc: OpenCascadeInstance,
  brepJson: BrepJSON,
  sourceOccBrep?: string,
): TopoDS_Shape {
  if (sourceOccBrep) {
    try {
      return deserializeShapeHelper(oc, sourceOccBrep);
    } catch {
      /* fall through to boundary rebuild */
    }
  }
  const fallback = buildPlanarFaceFromBoundaryHelper(oc, brepJson);
  if (!fallback) throw new Error("Could not build clean face from profile");
  return fallback;
}

/**
 * Translate `resultShape` to local space (origin = bbox center), optionally invert
 * a known input rotation, then extract brepJson + occBrep + edge/vertex/face buffers.
 * Caller adds positionOffset (= worldCenter) back to recover world-space placement.
 */
function postProcessShape(
  oc: OpenCascadeInstance,
  resultShape: TopoDS_Shape,
  options?: {
    invertRotation?:
      | { x: number; y: number; z: number; order: string }
      | undefined;
  },
): WorkerGeometryResult {
  const worldCenter = computeBoundingBoxCenter(oc, resultShape);
  let localShape = translateShape(oc, resultShape, negateVec3(worldCenter));

  const rot = options?.invertRotation;
  if (rot && (rot.x !== 0 || rot.y !== 0 || rot.z !== 0)) {
    localShape = applyRotation(oc, localShape, {
      ...negateVec3(rot),
      order: rot.order,
    });
  }

  // localShape is already centered; re-centering would chase tessellation-bbox drift.
  const { brepJson } = ocShapeToBRepHelper(oc, localShape, false);
  const occBrep = tryOptional(() => serializeShapeHelper(oc, localShape));
  const edgePositions = shapeToRawEdgeSegments(
    oc,
    localShape,
    TESSELLATE_LINEAR_EDGE,
  );
  const vertexPositions = shapeToVertexPositionsHelper(oc, localShape);
  const faceGeometry = shapeToRawGeometry(oc, localShape, 0.003, 0.1);

  return {
    brepJson,
    positionOffset: worldCenter,
    occBrep,
    edgePositions,
    vertexPositions,
    faceGeometry,
  };
}

export function handleExtrude(
  oc: OpenCascadeInstance,
  payload: ExtrudeRequest["payload"],
): WorkerGeometryResult {
  const cleanFace = restoreCleanFace(
    oc,
    payload.brepJson,
    payload.sourceOccBrep,
  );
  const extrudedShape = extrudeShapeHelper(
    oc,
    cleanFace,
    payload.depth,
    payload.direction,
    payload.normalVec,
    payload.symmetric,
  );
  return postProcessShape(oc, extrudedShape);
}

export function handleSweep(
  oc: OpenCascadeInstance,
  payload: SweepRequest["payload"],
): WorkerGeometryResult {
  const cleanFace = restoreCleanFace(
    oc,
    payload.brepJson,
    payload.sourceOccBrep,
  );

  // Sweep is computed in local space, face stays at origin and the path comes to it.
  const localPathPoints = payload.pathPoints.map((p) => ({
    x: p.x - payload.profilePosition.x,
    y: p.y - payload.profilePosition.y,
    z: p.z - payload.profilePosition.z,
  }));

  const pathWire = buildWireFromPointsHelper(oc, localPathPoints);
  if (!pathWire) throw new Error("Could not build path wire");

  const options = payload.options || {
    orientation: "perpendicular" as const,
    cornerMode: "right" as const,
  };
  const sweptShape = sweepShapeAdvancedHelper(oc, cleanFace, pathWire, options);

  return postProcessShape(oc, sweptShape);
}

export function handleLoft(
  oc: OpenCascadeInstance,
  payload: LoftRequest["payload"],
): WorkerGeometryResult {
  const worldFaces = payload.profiles.map((profile) => {
    let face = restoreCleanFace(oc, profile.brepJson, profile.occBrep);
    if (
      profile.position.x !== 0 ||
      profile.position.y !== 0 ||
      profile.position.z !== 0
    ) {
      face = translateShape(oc, face, profile.position);
    }
    return face;
  });

  const loftedShape = loftShapesHelper(
    oc,
    worldFaces,
    true,
    payload.isRuled ?? false,
  );
  return postProcessShape(oc, loftedShape);
}

export function handleRevolve(
  oc: OpenCascadeInstance,
  payload: RevolveRequest["payload"],
): WorkerGeometryResult {
  const cleanFace = restoreCleanFace(
    oc,
    payload.brepJson,
    payload.sourceOccBrep,
  );

  // Axis coordinates are in world space, so the face has to follow.
  const positionedFace = translateShape(oc, cleanFace, payload.profilePosition);

  let revolvedShape = revolveShapeHelper(
    oc,
    positionedFace,
    payload.axisOrigin,
    payload.axisDir,
    payload.angleRadians,
  );

  if (payload.direction === "two" && payload.angleRadians2) {
    const reverseDir = negateVec3(payload.axisDir);
    const reverseShape = revolveShapeHelper(
      oc,
      positionedFace,
      payload.axisOrigin,
      reverseDir,
      payload.angleRadians2,
    );
    revolvedShape = booleanUnionHelper(oc, revolvedShape, reverseShape);
  }

  const result = postProcessShape(oc, revolvedShape);
  result.positionOffset = {
    x: result.positionOffset.x - payload.profilePosition.x,
    y: result.positionOffset.y - payload.profilePosition.y,
    z: result.positionOffset.z - payload.profilePosition.z,
  };
  return result;
}

export function handleFillet(
  oc: OpenCascadeInstance,
  payload: FilletRequest["payload"],
): WorkerGeometryResult {
  const worldShape = buildWorldShape(
    oc,
    payload.brepJson,
    payload.position,
    payload.occBrep,
    payload.rotation,
  );

  const skipFix = !!payload.occBrep;
  const filleted = filletEdgesHelper(
    oc,
    worldShape,
    payload.edgeIndices,
    payload.radius,
    skipFix,
  );
  const result = postProcessShape(oc, filleted, {
    invertRotation: payload.rotation,
  });
  result.positionOffset = {
    x: result.positionOffset.x - payload.position.x,
    y: result.positionOffset.y - payload.position.y,
    z: result.positionOffset.z - payload.position.z,
  };
  return result;
}

export function handleChamfer(
  oc: OpenCascadeInstance,
  payload: ChamferRequest["payload"],
): WorkerGeometryResult {
  const worldShape = buildWorldShape(
    oc,
    payload.brepJson,
    payload.position,
    payload.occBrep,
    payload.rotation,
  );

  const skipFix = !!payload.occBrep;
  const chamfered = chamferEdgesHelper(
    oc,
    worldShape,
    payload.edgeIndices,
    payload.distance,
    skipFix,
  );
  const result = postProcessShape(oc, chamfered, {
    invertRotation: payload.rotation,
  });
  result.positionOffset = {
    x: result.positionOffset.x - payload.position.x,
    y: result.positionOffset.y - payload.position.y,
    z: result.positionOffset.z - payload.position.z,
  };
  return result;
}

function applyRotation(
  oc: OpenCascadeInstance,
  shape: TopoDS_Shape,
  rotation: { x: number; y: number; z: number; order: string },
): TopoDS_Shape {
  // XYZ-ordered Euler → quaternion. Match Three.js's default rotation order.
  const cx = Math.cos(rotation.x / 2),
    sx = Math.sin(rotation.x / 2);
  const cy = Math.cos(rotation.y / 2),
    sy = Math.sin(rotation.y / 2);
  const cz = Math.cos(rotation.z / 2),
    sz = Math.sin(rotation.z / 2);
  const qx = sx * cy * cz + cx * sy * sz;
  const qy = cx * sy * cz - sx * cy * sz;
  const qz = cx * cy * sz + sx * sy * cz;
  const qw = cx * cy * cz - sx * sy * sz;

  const quat = new oc.gp_Quaternion_2(qx, qy, qz, qw);
  const trsf = new oc.gp_Trsf_1();
  trsf.SetRotation_2(quat);
  quat.delete();
  const result = applyTransform(oc, shape, trsf, true);
  trsf.delete();
  return result;
}

export function handleBoolean(
  oc: OpenCascadeInstance,
  payload: BooleanRequest["payload"],
): WorkerBooleanResult {
  const shapes = payload.operands.map((op) => {
    // For compounds, unifiedBRep is the merged result; fall back to the first child if missing.
    let brepJson = op.brepJson;
    type CompoundBrepJSON = BrepJSON & {
      type?: string;
      unifiedBRep?: BrepJSON;
      children?: BrepJSON[];
    };
    const maybeCompound = brepJson as CompoundBrepJSON;
    if (maybeCompound?.type === "compound") {
      brepJson =
        maybeCompound.unifiedBRep ?? maybeCompound.children?.[0] ?? brepJson;
    }
    return buildWorldShape(oc, brepJson, op.position, op.occBrep, op.rotation);
  });

  if (shapes.length < 2)
    throw new Error("Need at least 2 operands for boolean");

  let resultShape = shapes[0]!;
  const booleanFn =
    payload.operation === "union"
      ? booleanUnionHelper
      : payload.operation === "difference"
        ? booleanDifferenceHelper
        : booleanIntersectionHelper;

  for (let i = 1; i < shapes.length; i++) {
    resultShape = booleanFn(oc, resultShape, shapes[i]!);
  }

  const { positionOffset, ...rest } = postProcessShape(oc, resultShape);
  return { ...rest, position: positionOffset, removedNodeIds: [] };
}

export function handleEdgeAnalysis(
  oc: OpenCascadeInstance,
  payload: EdgeAnalysisRequest["payload"],
): WorkerEdgeAnalysisResult {
  const shape = buildWorldShape(
    oc,
    payload.brepJson,
    payload.position,
    payload.occBrep,
    payload.rotation,
  );

  const skipFix = !!payload.occBrep;
  const edges = getEdgeLineSegmentsPerEdgeHelper(
    oc,
    shape,
    TESSELLATE_LINEAR_EDGE,
    skipFix,
    payload.allEdges,
  );
  return { edges };
}

export function handlePreviewGeometry(
  oc: OpenCascadeInstance,
  payload: PreviewGeometryRequest["payload"],
): WorkerPreviewResult {
  const cleanFace = restoreCleanFace(
    oc,
    payload.brepJson,
    payload.sourceOccBrep,
  );
  // Caller scales Z at render time, so depth=1 is enough for the preview shape.
  const previewShape = extrudeShapeHelper(
    oc,
    cleanFace,
    1,
    1,
    payload.normalVec,
  );
  const faceGeometry = shapeToRawGeometry(oc, previewShape, 0.1, 0.5);
  return { faceGeometry };
}

/** Build a single closed planar face from one or more edges by wiring them up. */
function tryMakeFaceFromEdges(
  oc: OpenCascadeInstance,
  edges: Array<TopoDS_Shape>,
): TopoDS_Shape | null {
  if (edges.length === 0) return null;
  let wire;
  try {
    wire =
      edges.length === 1
        ? makeWireFromEdge(oc, edges[0]! as TopoDS_Edge)
        : makeWireFromEdges(oc, edges);
  } catch {
    return null;
  }
  if (edges.length > 1 && !wire.Closed_1()) return null;
  try {
    return makePlanarFace(oc, wire);
  } catch {
    return null;
  }
}

interface SketchPrimitiveLike {
  construction?: boolean;
  origin?: boolean;
}

export function handleSketchToBrep(
  oc: OpenCascadeInstance,
  payload: SketchToBrepRequest["payload"],
): WorkerSketchBrepResult {
  const nonConstructionPrimitives = payload.primitives.filter((p) => {
    const meta = p as SketchPrimitiveLike;
    return !meta.construction && !meta.origin;
  });
  const pointMap = buildSketchPointMap(payload.primitives);
  const { circleEdges, otherEdges } = buildSketchEdgesHelper(
    oc,
    nonConstructionPrimitives,
    pointMap,
  );

  const faces: TopoDS_Shape[] = [];
  for (const edge of circleEdges) {
    const f = tryMakeFaceFromEdges(oc, [edge]);
    if (f) faces.push(f);
  }
  if (otherEdges.length > 0) {
    const f = tryMakeFaceFromEdges(oc, otherEdges);
    if (f) faces.push(f);
  }

  if (faces.length === 0)
    return { brepJson: { vertices: [], edges: [], faces: [] } };

  // Union faces
  let resultShape = faces[0]!;
  for (let i = 1; i < faces.length; i++) {
    try {
      const next = faces[i]!;
      resultShape = withProgressRange(oc, (pr) => {
        const fuser = new oc.BRepAlgoAPI_Fuse_3(resultShape, next, pr);
        const fused = fuser.IsDone() ? fuser.Shape() : resultShape;
        fuser.delete();
        return fused;
      });
    } catch (e) {
      // A failed fuse leaves resultShape as the previous accumulator, so
      // continuing keeps the loft mostly intact. Log so a silent topological
      // bug doesn't hide here.
      debugLog(`[loft] face #${i} fuse failed, skipping:`, e);
    }
  }

  resultShape = transformShapeToPlaneHelper(oc, resultShape, payload.plane);
  const { brepJson } = ocShapeToBRepHelper(oc, resultShape, false);
  return { brepJson };
}

export function handleSketchToProfiles(
  oc: OpenCascadeInstance,
  payload: SketchToProfilesRequest["payload"],
): WorkerSketchProfilesResult {
  const nonConstructionPrimitives = payload.primitives.filter((p) => {
    const meta = p as SketchPrimitiveLike;
    return !meta.construction && !meta.origin;
  });
  const pointMap = buildSketchPointMap(payload.primitives);
  const { circleEdges, otherEdges } = buildSketchEdgesHelper(
    oc,
    nonConstructionPrimitives,
    pointMap,
  );

  const allEdges = [...circleEdges, ...otherEdges];
  if (allEdges.length === 0) return { profiles: [], success: false };

  let detectedFaces = detectProfileRegionsHelper(oc, allEdges);

  // Fallback: build faces separately
  if (detectedFaces.length === 0) {
    const faces: TopoDS_Shape[] = [];
    for (const edge of circleEdges) {
      const f = tryMakeFaceFromEdges(oc, [edge]);
      if (f) faces.push(f);
    }
    if (otherEdges.length > 0) {
      const f = tryMakeFaceFromEdges(oc, otherEdges);
      if (f) faces.push(f);
    }
    detectedFaces = faces;
  }

  detectedFaces = detectedFaces.map((face) => {
    const transformed = transformShapeToPlaneHelper(oc, face, payload.plane);
    return asFace(oc, transformed);
  });

  const profiles: WorkerSketchProfilesResult["profiles"] = [];
  for (let i = 0; i < detectedFaces.length; i++) {
    const face = detectedFaces[i]!;
    const area = calculateFaceAreaHelper(oc, face);
    if (Math.abs(area) < 1e-6) continue;

    const { brepJson, center } = faceToBrepWithCenterHelper(oc, face);
    if (brepJson.faces.length === 0) continue;

    const profileOccBrep = tryOptional(() => {
      const centeredFace = translateShape(oc, face, negateVec3(center));
      return serializeShapeHelper(oc, centeredFace);
    });

    profiles.push({
      id: `${payload.sketchId}_profile_${i}`,
      brepJson,
      area: Math.abs(area),
      isOuter: area < 0,
      center,
      occBrep: profileOccBrep,
    });
  }

  return { profiles, success: profiles.length > 0 };
}

export function handleProcessProfile(
  oc: OpenCascadeInstance,
  payload: ProcessProfileRequest["payload"],
): WorkerProcessProfileResult {
  let shape: TopoDS_Shape | null = null;
  if (payload.occBrep) {
    // Silent fallback by design: if the serialized occBrep can't be
    // re-hydrated (e.g. cross-version BRep), reconstruct from brepJson below.
    try {
      shape = deserializeShapeHelper(oc, payload.occBrep);
    } catch {
      shape = null;
    }
  }
  if (!shape) shape = brepToOCShapeHelper(oc, payload.brepJson);

  const edgeAndVertex = tryOptional(() => ({
    edgePositions: shapeToRawEdgeSegments(
      oc,
      shape!,
      TESSELLATE_LINEAR_EDGE,
      true,
    ),
    vertexPositions: shapeToVertexPositionsHelper(oc, shape!, true),
  }));
  const occBrep =
    payload.occBrep ?? tryOptional(() => serializeShapeHelper(oc, shape!));

  return {
    edgePositions: edgeAndVertex?.edgePositions,
    vertexPositions: edgeAndVertex?.vertexPositions,
    occBrep,
  };
}

export function handleUnifyCompound(
  oc: OpenCascadeInstance,
  payload: UnifyCompoundRequest["payload"],
): { brepJson: BrepJSON } {
  const children = payload.childrenBrepJson;
  if (children.length === 0)
    return { brepJson: { vertices: [], edges: [], faces: [] } };
  if (children.length === 1) {
    const { brepJson } = ocShapeToBRepHelper(
      oc,
      brepToOCShapeHelper(oc, children[0]!),
      false,
    );
    return { brepJson };
  }

  let resultShape = brepToOCShapeHelper(oc, children[0]!);
  for (let i = 1; i < children.length; i++) {
    const nextShape = brepToOCShapeHelper(oc, children[i]!);
    resultShape = booleanUnionHelper(oc, resultShape, nextShape);
  }

  const { brepJson } = ocShapeToBRepHelper(oc, resultShape, false);
  return { brepJson };
}

export function handleImportFile(
  oc: OpenCascadeInstance,
  payload: ImportFileRequest["payload"],
): WorkerImportResult {
  const shape =
    payload.format === "step"
      ? readSTEPHelper(oc, payload.fileBytes)
      : readSTLHelper(oc, payload.fileBytes);

  const elements: WorkerImportResult["elements"] = [];
  for (const decomposed of decomposeShapeForImport(oc, shape)) {
    elements.push(decomposed);
  }
  return { elements };
}

function decomposeShapeForImport(
  oc: OpenCascadeInstance,
  shape: TopoDS_Shape,
): WorkerImportResult["elements"] {
  const results: WorkerImportResult["elements"] = [];

  if (shape.ShapeType() === oc.TopAbs_ShapeEnum.TopAbs_COMPOUND) {
    const iterator = new oc.TopoDS_Iterator_2(shape, true, true);
    while (iterator.More()) {
      results.push(decomposeChildForImport(oc, iterator.Value()));
      iterator.Next();
    }
    iterator.delete();
    if (results.length === 0) results.push(decomposeChildForImport(oc, shape));
  } else {
    results.push(decomposeChildForImport(oc, shape));
  }
  return results;
}

function decomposeChildForImport(
  oc: OpenCascadeInstance,
  shape: TopoDS_Shape,
): WorkerImportResult["elements"][0] {
  const position = computeBoundingBoxCenter(oc, shape);
  const { brepJson } = ocShapeToBRepHelper(oc, shape, true);

  const localShape = tryOptional(() =>
    translateShape(oc, shape, negateVec3(position)),
  );
  const occBrep =
    localShape && tryOptional(() => serializeShapeHelper(oc, localShape));
  const edgeAndVertex =
    localShape &&
    tryOptional(() => ({
      edgePositions: shapeToRawEdgeSegments(
        oc,
        localShape,
        TESSELLATE_LINEAR_EDGE,
      ),
      vertexPositions: shapeToVertexPositionsHelper(oc, localShape),
    }));

  return {
    brepJson,
    position,
    occBrep: occBrep || undefined,
    edgePositions: edgeAndVertex ? edgeAndVertex.edgePositions : undefined,
    vertexPositions: edgeAndVertex ? edgeAndVertex.vertexPositions : undefined,
  };
}

export function handleExportFile(
  oc: OpenCascadeInstance,
  payload: ExportFileRequest["payload"],
): WorkerExportResult {
  if (payload.format === "step") {
    // STEP: one Transfer call per element so each becomes a labelled root
    // in the output file (downstream tools show them as separate bodies).
    const shapes = payload.elements.map((el) =>
      buildWorldShape(oc, el.brepJson, el.position, el.occBrep, el.rotation),
    );
    return { fileBytes: writeSTEPHelper(oc, shapes) };
  }

  const builder = new oc.BRep_Builder();
  const compound = new oc.TopoDS_Compound();
  builder.MakeCompound(compound);

  for (const el of payload.elements) {
    const shape = buildWorldShape(
      oc,
      el.brepJson,
      el.position,
      el.occBrep,
      el.rotation,
    );
    builder.Add(compound, shape);
  }

  return { fileBytes: writeSTLHelper(oc, compound) };
}

export function handleEdgeLength(
  oc: OpenCascadeInstance,
  payload: EdgeLengthRequest["payload"],
): WorkerEdgeLengthResult {
  const hasOccBrep = !!payload.occBrep;
  const shape = buildWorldShape(
    oc,
    payload.brepJson,
    payload.position,
    payload.occBrep,
    payload.rotation,
  );
  const length = getEdgeLengthHelper(oc, shape, payload.edgeIndex, hasOccBrep);
  return { length };
}

export function handleEdgeDirection(
  oc: OpenCascadeInstance,
  payload: EdgeDirectionRequest["payload"],
): WorkerEdgeDirectionResult {
  const hasOccBrep = !!payload.occBrep;
  const shape = buildWorldShape(
    oc,
    payload.brepJson,
    payload.position,
    payload.occBrep,
    payload.rotation,
  );
  const direction = getEdgeDirectionAtMidpointHelper(
    oc,
    shape,
    payload.edgeIndex,
    hasOccBrep,
  );
  return { direction };
}

export function handleSketchToWire(
  oc: OpenCascadeInstance,
  payload: SketchToWireRequest["payload"],
): WorkerSketchWireResult | null {
  return sketchToWireHelper(oc, payload.primitives, payload.plane);
}

function buildWorldShape(
  oc: OpenCascadeInstance,
  brepJson: BrepJSON,
  position: Vec3,
  occBrep?: string,
  rotation?: { x: number; y: number; z: number; order: string },
): TopoDS_Shape {
  const hasRotation =
    rotation &&
    (Math.abs(rotation.x) > 1e-9 ||
      Math.abs(rotation.y) > 1e-9 ||
      Math.abs(rotation.z) > 1e-9);

  if (hasRotation) {
    const localShape = occBrep
      ? deserializeShapeHelper(oc, occBrep)
      : brepToOCShapeHelper(oc, brepJson);

    const rotatedShape = applyRotation(oc, localShape, rotation!);
    const trsf = new oc.gp_Trsf_1();
    const vec = makeVec(oc, position.x, position.y, position.z);
    trsf.SetTranslationPart(vec);
    vec.delete();
    const result = applyTransform(oc, rotatedShape, trsf, true);
    trsf.delete();
    return result;
  }
  return occBrep
    ? occBrepToOCShapeHelper(oc, occBrep, position)
    : brepToOCShapeHelper(oc, brepJson, position);
}
