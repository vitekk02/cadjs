import * as THREE from "three";
import type { NodeId } from "../scene-operations/types";

// Sketch plane types
export type SketchPlaneType = "XY" | "XZ" | "YZ" | "offset" | "face";

export interface SketchPlane {
  type: SketchPlaneType;
  origin: THREE.Vector3;
  normal: THREE.Vector3;
  xAxis: THREE.Vector3;
  yAxis: THREE.Vector3;
  offset?: number | undefined;
  sourceElementId?: NodeId | undefined;
}

// Primitive types for planegcs compatibility
export type SketchPrimitiveType = "point" | "line" | "circle" | "arc";

export interface SketchPoint {
  id: string;
  type: "point";
  x: number;
  y: number;
  fixed?: boolean | undefined;
  origin?: boolean | undefined; // Origin construction geometry, undeletable, excluded from BRep
}

export interface SketchLine {
  id: string;
  type: "line";
  p1Id: string; // Reference to point
  p2Id: string;
  construction?: boolean | undefined; // Construction line (orange dashed, excluded from BRep)
  origin?: boolean | undefined; // Origin axis line, undeletable, excluded from BRep, solid colored rendering
}

export interface SketchCircle {
  id: string;
  type: "circle";
  centerId: string; // Reference to center point
  radius: number;
  construction?: boolean | undefined; // Construction circle
}

export interface SketchArc {
  id: string;
  type: "arc";
  centerId: string;
  startId: string;
  endId: string;
  radius: number;
  construction?: boolean | undefined; // Construction arc
}

export type SketchPrimitive =
  | SketchPoint
  | SketchLine
  | SketchCircle
  | SketchArc;

/** True when `p` is a Line/Circle/Arc carrying the `construction` flag set. */
export function isConstructionPrimitive(
  p: SketchPrimitive | undefined,
): boolean {
  return !!p && p.type !== "point" && !!p.construction;
}

// Constraint types matching planegcs API
export type GeometricConstraintType =
  | "coincident"
  | "horizontal"
  | "vertical"
  | "parallel"
  | "perpendicular"
  | "tangent"
  | "equal"
  | "concentric"
  | "pointOnLine"
  | "pointOnCircle";

export type DimensionalConstraintType =
  | "distance"
  | "distanceX"
  | "distanceY"
  | "angle"
  | "radius"
  | "diameter";

export type ConstraintType =
  | GeometricConstraintType
  | DimensionalConstraintType;

/** Fields common to both {@link GeometricConstraint} and {@link DimensionalConstraint}. */
export interface SketchConstraintBase {
  id: string;
  primitiveIds: string[];
  driving?: boolean | undefined; // True = driving constraint, false = reference/driven
  labelOffset?: { x: number; y: number } | undefined; // User-dragged label offset in sketch 2D coords
}

export interface GeometricConstraint extends SketchConstraintBase {
  type: GeometricConstraintType;
}

export interface DimensionalConstraint extends SketchConstraintBase {
  type: DimensionalConstraintType;
  /** Required for dimensional constraints, the value is what the constraint enforces. */
  value: number;
}

export type SketchConstraint = GeometricConstraint | DimensionalConstraint;

const DIMENSIONAL_TYPES: ReadonlySet<ConstraintType> = new Set<ConstraintType>([
  "distance",
  "distanceX",
  "distanceY",
  "angle",
  "radius",
  "diameter",
]);

export function isDimensionalConstraintType(
  t: ConstraintType,
): t is DimensionalConstraintType {
  return DIMENSIONAL_TYPES.has(t);
}

export function isDimensionalConstraint(
  c: SketchConstraint,
): c is DimensionalConstraint {
  return isDimensionalConstraintType(c.type);
}

export function isGeometricConstraint(
  c: SketchConstraint,
): c is GeometricConstraint {
  return !isDimensionalConstraint(c);
}

/**
 * Build a SketchConstraint of the right shape for its type. Dimensional
 * types require `value`; geometric types ignore it. Throws if a dimensional
 * type is passed without a value (a programmer error, UI flows must collect
 * the value before calling).
 */
export function makeSketchConstraint(
  id: string,
  type: ConstraintType,
  primitiveIds: string[],
  value: number | undefined,
  driving: boolean = true,
): SketchConstraint {
  if (isDimensionalConstraintType(type)) {
    if (value === undefined) {
      throw new Error(`Dimensional constraint "${type}" requires a value`);
    }
    return { id, type, primitiveIds, value, driving };
  }
  return { id, type, primitiveIds, driving };
}

// Sketch status
export type SketchStatus =
  | "underconstrained"
  | "fully_constrained"
  | "overconstrained";

// Main Sketch interface
export interface Sketch {
  id: string;
  plane: SketchPlane;
  primitives: SketchPrimitive[];
  constraints: SketchConstraint[];
  /**
   * Degrees of freedom remaining after constraint solving.
   * `0` ⇒ fully constrained; `> 0` ⇒ underconstrained; `< 0` ⇒ overconstrained.
   * Drives the `status` discriminator above.
   */
  dof: number;
  status: SketchStatus;
}

// Solve result
export interface SolveResult {
  success: boolean;
  sketch: Sketch; // Updated with solved positions
  /** Same semantics as {@link Sketch.dof}, see field doc above. */
  dof: number;
  status: SketchStatus;
  redundantConstraintIds?: string[] | undefined;
  conflictingConstraintIds?: string[] | undefined;
}

// Result of adding a constraint and solving
export type ConstraintResultStatus =
  | "applied"
  | "redundant"
  | "conflicting"
  | "failed";

export interface ConstraintResult {
  sketch: Sketch | null;
  status: ConstraintResultStatus;
}

// Helper function to create default sketch planes
export function createSketchPlane(
  type: SketchPlaneType,
  origin: THREE.Vector3 = new THREE.Vector3(0, 0, 0),
): SketchPlane {
  switch (type) {
    case "XY":
      return {
        type,
        origin: origin.clone(),
        normal: new THREE.Vector3(0, 0, 1),
        xAxis: new THREE.Vector3(1, 0, 0),
        yAxis: new THREE.Vector3(0, 1, 0),
      };
    case "XZ":
      return {
        type,
        origin: origin.clone(),
        normal: new THREE.Vector3(0, 1, 0),
        xAxis: new THREE.Vector3(1, 0, 0),
        yAxis: new THREE.Vector3(0, 0, 1),
      };
    case "YZ":
      return {
        type,
        origin: origin.clone(),
        normal: new THREE.Vector3(1, 0, 0),
        xAxis: new THREE.Vector3(0, 1, 0),
        yAxis: new THREE.Vector3(0, 0, 1),
      };
    default:
      // For "offset" and "face" types, default to XY plane
      return {
        type,
        origin: origin.clone(),
        normal: new THREE.Vector3(0, 0, 1),
        xAxis: new THREE.Vector3(1, 0, 0),
        yAxis: new THREE.Vector3(0, 1, 0),
      };
  }
}

// Create a sketch plane from an arbitrary normal and origin
export function createSketchPlaneFromNormal(
  normal: THREE.Vector3,
  origin: THREE.Vector3,
  sourceElementId?: NodeId,
): SketchPlane {
  const n = normal.clone().normalize();
  // Compute xAxis using "least-aligned world axis" technique
  const worldY = new THREE.Vector3(0, 1, 0);
  const worldX = new THREE.Vector3(1, 0, 0);
  // If normal is nearly parallel to Y, use X as reference
  const ref = Math.abs(n.dot(worldY)) > 0.9 ? worldX : worldY;
  const xAxis = new THREE.Vector3().crossVectors(ref, n).normalize();
  const yAxis = new THREE.Vector3().crossVectors(n, xAxis).normalize();

  return {
    type: sourceElementId ? "face" : "offset",
    origin: origin.clone(),
    normal: n,
    xAxis,
    yAxis,
    sourceElementId,
  };
}

// Type guards
export function isSketchPoint(
  primitive: SketchPrimitive,
): primitive is SketchPoint {
  return primitive.type === "point";
}

export function isSketchLine(
  primitive: SketchPrimitive,
): primitive is SketchLine {
  return primitive.type === "line";
}

export function isSketchCircle(
  primitive: SketchPrimitive,
): primitive is SketchCircle {
  return primitive.type === "circle";
}

export function isSketchArc(
  primitive: SketchPrimitive,
): primitive is SketchArc {
  return primitive.type === "arc";
}

// Lookup helpers, narrow `Array.find` result through the type guard.
// Without these the call site needs `as SketchX | undefined` because TS
// cannot follow the `&& isSketchX(p)` narrowing through `Array.find`.

export function findSketchPoint(
  primitives: readonly SketchPrimitive[],
  id: string,
): SketchPoint | undefined {
  const p = primitives.find((x) => x.id === id);
  return p && isSketchPoint(p) ? p : undefined;
}

export function findSketchLine(
  primitives: readonly SketchPrimitive[],
  id: string,
): SketchLine | undefined {
  const p = primitives.find((x) => x.id === id);
  return p && isSketchLine(p) ? p : undefined;
}

export function findSketchCircle(
  primitives: readonly SketchPrimitive[],
  id: string,
): SketchCircle | undefined {
  const p = primitives.find((x) => x.id === id);
  return p && isSketchCircle(p) ? p : undefined;
}

export function findSketchArc(
  primitives: readonly SketchPrimitive[],
  id: string,
): SketchArc | undefined {
  const p = primitives.find((x) => x.id === id);
  return p && isSketchArc(p) ? p : undefined;
}

/**
 * Result of converting a sketch to multiple profiles.
 */
export interface SketchConversionResult {
  profiles: Array<{
    id: string;
    brep: import("../geometry").Brep; // Centered at origin (local space)
    area: number;
    isOuter: boolean;
    center: { x: number; y: number; z: number }; // World position of the profile center
    occBrep?: string | undefined; // Serialized analytic OCC face in LOCAL space (centered)
  }>;
  success: boolean;
}

/**
 * Operation types for feature tree nodes.
 */
export type BuiltInOperationType =
  | "union"
  | "difference"
  | "intersection"
  | "extrude"
  | "fillet"
  | "chamfer"
  | "sweep"
  | "loft"
  | "revolve";

// Open union: consumers can use custom operation type strings on feature-tree
// nodes; pair with `iconForType` / `labelForType` props on the starter's
// FeatureTree to render them.
export type OperationType = BuiltInOperationType | (string & {});

/**
 * Feature tree node types for hierarchical display.
 */
export type FeatureNodeType =
  | "sketch"
  | "profile"
  | "body"
  | "folder"
  | "operation";

/**
 * A node in the feature tree hierarchy.
 * Used to display sketches, profiles, and bodies in a tree view.
 */
export interface FeatureNode {
  id: string;
  type: FeatureNodeType;
  name: string;
  visible: boolean;
  expanded?: boolean | undefined;
  children?: FeatureNode[] | undefined;
  sourceSketchId?: string | undefined; // For profiles/bodies: which sketch they came from
  elementId?: NodeId | undefined; // Link to SceneElement.nodeId for bodies
  profileId?: string | undefined; // For bodies: which profile they came from
  operationType?: OperationType | undefined; // For operation nodes: which operation type
}

export type BrowserSectionType = "origin" | "bodies" | "sketches";
export type BrowserItemType =
  | "body"
  | "sketch"
  | "profile"
  | "operation"
  | "plane"
  | "axis"
  | "origin-point";

export interface BrowserSection {
  id: string;
  label: string;
  sectionType: BrowserSectionType;
  expanded: boolean;
  count: number;
  items: BrowserItem[];
}

export interface BrowserItem {
  id: string;
  label: string;
  itemType: BrowserItemType;
  visible: boolean;
  expanded?: boolean | undefined;
  elementId?: NodeId | undefined;
  // Back-reference for browser→tree navigation; can be a feature-tree id
  // (`FeatureNode.id`) or a static origin string ("origin-xy"). Not a NodeId.
  sourceNodeId?: string | undefined;
  children?: BrowserItem[] | undefined;
  operationType?: OperationType | undefined;
}
