import { useCallback, useRef, useState } from "react";
import * as THREE from "three";
import { Line2 } from "three/examples/jsm/lines/Line2.js";
import { useCadCore } from "../../../contexts/CoreContext";
import { useCadVisualizer } from "../../../contexts/VisualizerContext";
import {
  Sketch,
  SketchPoint,
  SketchLine,
  SketchCircle,
  SketchArc,
  SketchConstraint,
  ConstraintResultStatus,
  isSketchPoint,
  isSketchLine,
  isSketchCircle,
  isSketchArc,
} from "../../../types/sketch-types";
import { InferencePoint } from "../../useSketchInference";
import { PendingLineDimension } from "../types";
import {
  SKETCH_CONFIG,
  COLORS,
  pointToLineDistance,
  createLine2FromPoints,
  getAdaptiveSegments,
  createLinePreview,
  createRectanglePreview,
  createCirclePreview,
  SketchTo3D,
} from "../sketch-helpers";
import {
  SKETCH_POINT_SNAP_TOL,
  SKETCH_ZERO_LENGTH_TOL,
} from "../../../sketch-tolerances";
import { SKETCH_PLANE_Z_LIFT_MM } from "../../../visual-constants";

interface UseSketchDrawingParams {
  generateId: (prefix: string) => string;
  sketchTo3DRef: React.MutableRefObject<SketchTo3D>;
  cleanupInferenceObjects: () => void;
  showConstraintFeedback: (status: ConstraintResultStatus) => void;
  // Ctrl-held suppresses auto-constraints; lastSnapRef reflects the latest inference snap.
  ctrlHeldRef: React.MutableRefObject<boolean>;
  lastSnapRef: React.MutableRefObject<InferencePoint | null>;
}

export function useSketchDrawing({
  generateId,
  sketchTo3DRef,
  cleanupInferenceObjects: _cleanupInferenceObjects,
  showConstraintFeedback,
  ctrlHeldRef,
  lastSnapRef,
}: UseSketchDrawingParams) {
  void _cleanupInferenceObjects;
  const {
    activeSketch,
    addPrimitive,
    addConstraintAndSolve,
    solveSketch,
    pushSketchUndo,
  } = useCadCore();
  const { scene, camera, renderer, requestRender } = useCadVisualizer();

  const { DOUBLE_CLICK_THRESHOLD, SNAP_DISTANCE } = SKETCH_CONFIG;

  const isDrawingRef = useRef(false);
  const previewObjectRef = useRef<THREE.Object3D | null>(null);
  const centerPointRef = useRef<THREE.Vector3 | null>(null);

  const [isChaining, setIsChaining] = useState(false);
  const chainStartPointRef = useRef<THREE.Vector3 | null>(null);
  const chainStartPointIdRef = useRef<string | null>(null);
  const chainStartIsExistingRef = useRef<boolean>(false);
  const lastClickTimeRef = useRef<number>(0);
  const chainStartSnapRef = useRef<InferencePoint | null>(null);

  const [pendingLineDimension, setPendingLineDimension] =
    useState<PendingLineDimension | null>(null);

  const rectStartRef = useRef<THREE.Vector3 | null>(null);

  const arcStepRef = useRef<number>(0);
  const arcStartPointRef = useRef<THREE.Vector3 | null>(null);
  const arcEndPointRef = useRef<THREE.Vector3 | null>(null);

  const findNearbyPoint = useCallback(
    (point: THREE.Vector3): SketchPoint | null => {
      if (!activeSketch) return null;

      for (const primitive of activeSketch.primitives) {
        if (isSketchPoint(primitive)) {
          const dist = Math.sqrt(
            Math.pow(point.x - primitive.x, 2) +
              Math.pow(point.y - primitive.y, 2),
          );
          if (dist < SNAP_DISTANCE) {
            return primitive;
          }
        }
      }
      return null;
    },
    [activeSketch, SNAP_DISTANCE],
  );

  const getOrCreatePoint = useCallback(
    (
      point: THREE.Vector3,
      fixed: boolean = false,
    ): { id: string; isExisting: boolean } => {
      const nearbyPoint = findNearbyPoint(point);
      if (nearbyPoint) {
        return { id: nearbyPoint.id, isExisting: true };
      }

      const newPoint: SketchPoint = {
        id: generateId("pt"),
        type: "point",
        x: point.x,
        y: point.y,
        fixed,
      };
      pushSketchUndo();
      addPrimitive(newPoint);
      return { id: newPoint.id, isExisting: false };
    },
    [findNearbyPoint, addPrimitive, generateId, pushSketchUndo],
  );

  const cleanupDrawingPreview = useCallback(() => {
    if (previewObjectRef.current && scene) {
      scene.remove(previewObjectRef.current);
      const preview = previewObjectRef.current;
      if (
        preview instanceof Line2 ||
        preview instanceof THREE.Line ||
        preview instanceof THREE.Mesh
      ) {
        preview.geometry.dispose();
        (preview.material as THREE.Material).dispose();
      }
      previewObjectRef.current = null;
      requestRender();
    }
  }, [scene, requestRender]);

  // Returns the post-solve sketch so callers can read updated coords.
  const autoApplyHVConstraint = useCallback(
    async (
      lineId: string,
      p1: THREE.Vector3,
      p2: THREE.Vector3,
    ): Promise<Sketch | null> => {
      const horizontalTolerance = SKETCH_CONFIG.ALIGNMENT_TOLERANCE;
      const verticalTolerance = SKETCH_CONFIG.ALIGNMENT_TOLERANCE;

      const dx = p2.x - p1.x;
      const dy = p2.y - p1.y;
      const angle = Math.abs(Math.atan2(dy, dx));

      if (
        angle < horizontalTolerance ||
        Math.abs(angle - Math.PI) < horizontalTolerance
      ) {
        const constraint: SketchConstraint = {
          id: generateId("const"),
          type: "horizontal",
          primitiveIds: [lineId],
          driving: true,
        };
        const result = await addConstraintAndSolve(constraint);
        if (result.status === "applied") {
          return result.sketch;
        }
        return null;
      }

      if (
        Math.abs(angle - Math.PI / 2) < verticalTolerance ||
        Math.abs(angle + Math.PI / 2) < verticalTolerance
      ) {
        const constraint: SketchConstraint = {
          id: generateId("const"),
          type: "vertical",
          primitiveIds: [lineId],
          driving: true,
        };
        const result = await addConstraintAndSolve(constraint);
        if (result.status === "applied") {
          return result.sketch;
        }
        return null;
      }

      return null;
    },
    [generateId, addConstraintAndSolve],
  );

  const autoApplyCoincidentConstraint = useCallback(
    async (
      pointId: string,
      isExisting: boolean,
      snapInfo: InferencePoint | null,
    ) => {
      if (isExisting || !snapInfo || !activeSketch) return;

      const sourcePrim = activeSketch.primitives.find(
        (p) => p.id === snapInfo.sourceId,
      );
      if (!sourcePrim) return;

      let constraint: SketchConstraint | null = null;

      if (snapInfo.type === "center" && isSketchCircle(sourcePrim)) {
        constraint = {
          id: generateId("const"),
          type: "coincident",
          primitiveIds: [pointId, sourcePrim.centerId],
          driving: true,
        };
      } else if (
        snapInfo.type === "quadrant" &&
        (isSketchCircle(sourcePrim) || isSketchArc(sourcePrim))
      ) {
        constraint = {
          id: generateId("const"),
          type: "pointOnCircle",
          primitiveIds: [pointId, snapInfo.sourceId],
          driving: true,
        };
      } else if (snapInfo.type === "endpoint") {
        if (isSketchLine(sourcePrim)) {
          const p1 = activeSketch.primitives.find(
            (p) => p.id === sourcePrim.p1Id,
          );
          const p2 = activeSketch.primitives.find(
            (p) => p.id === sourcePrim.p2Id,
          );
          let targetPointId: string | null = null;
          if (p1 && isSketchPoint(p1)) {
            const dist = Math.hypot(
              p1.x - snapInfo.position.x,
              p1.y - snapInfo.position.y,
            );
            if (dist < SKETCH_POINT_SNAP_TOL) targetPointId = p1.id;
          }
          if (!targetPointId && p2 && isSketchPoint(p2)) {
            const dist = Math.hypot(
              p2.x - snapInfo.position.x,
              p2.y - snapInfo.position.y,
            );
            if (dist < SKETCH_POINT_SNAP_TOL) targetPointId = p2.id;
          }
          if (targetPointId && targetPointId !== pointId) {
            constraint = {
              id: generateId("const"),
              type: "coincident",
              primitiveIds: [pointId, targetPointId],
              driving: true,
            };
          }
        }
      }

      if (constraint) {
        await addConstraintAndSolve(constraint);
      }
    },
    [activeSketch, generateId, addConstraintAndSolve],
  );

  const autoApplyPerpendicularConstraint = useCallback(
    async (
      lineId: string,
      p1: THREE.Vector3,
      p2: THREE.Vector3,
    ): Promise<boolean> => {
      if (!activeSketch) return false;

      const dx = p2.x - p1.x;
      const dy = p2.y - p1.y;
      const angle = Math.atan2(dy, dx);
      const tolerance = SKETCH_CONFIG.ALIGNMENT_TOLERANCE;

      for (const prim of activeSketch.primitives) {
        if (!isSketchLine(prim) || prim.id === lineId) continue;

        const pt1 = activeSketch.primitives.find((p) => p.id === prim.p1Id);
        const pt2 = activeSketch.primitives.find((p) => p.id === prim.p2Id);
        if (!pt1 || !pt2 || !isSketchPoint(pt1) || !isSketchPoint(pt2))
          continue;

        const existingAngle = Math.atan2(pt2.y - pt1.y, pt2.x - pt1.x);
        let diff = Math.abs(angle - existingAngle);
        diff = diff % Math.PI;
        if (diff > Math.PI / 2) diff = Math.PI - diff;

        if (Math.abs(diff - Math.PI / 2) < tolerance) {
          const constraint: SketchConstraint = {
            id: generateId("const"),
            type: "perpendicular",
            primitiveIds: [lineId, prim.id],
            driving: true,
          };
          const result = await addConstraintAndSolve(constraint);
          if (result.status === "applied") {
            return true;
          }
        }
      }
      return false;
    },
    [activeSketch, generateId, addConstraintAndSolve],
  );

  const autoApplyTangentConstraint = useCallback(
    async (
      lineId: string,
      p1: THREE.Vector3,
      p2: THREE.Vector3,
    ): Promise<boolean> => {
      if (!activeSketch) return false;

      const ldx = p2.x - p1.x;
      const ldy = p2.y - p1.y;
      const lineLen = Math.sqrt(ldx * ldx + ldy * ldy);
      if (lineLen < SKETCH_ZERO_LENGTH_TOL) return false;

      for (const prim of activeSketch.primitives) {
        if (!isSketchCircle(prim) && !isSketchArc(prim)) continue;

        const centerPrim = activeSketch.primitives.find(
          (p) => p.id === prim.centerId,
        );
        if (!centerPrim || !isSketchPoint(centerPrim)) continue;

        const radius = prim.radius;
        const cx = centerPrim.x;
        const cy = centerPrim.y;

        const dist = pointToLineDistance(
          { x: cx, y: cy },
          { x: p1.x, y: p1.y },
          { x: p2.x, y: p2.y },
        );

        if (Math.abs(dist - radius) < radius * 0.05 + 0.02) {
          const constraint: SketchConstraint = {
            id: generateId("const"),
            type: "tangent",
            primitiveIds: [lineId, prim.id],
            driving: true,
          };
          const result = await addConstraintAndSolve(constraint);
          if (result.status === "applied") {
            return true;
          }
        }
      }
      return false;
    },
    [activeSketch, generateId, addConstraintAndSolve],
  );

  const calculateArcFromThreePoints = useCallback(
    (
      start: THREE.Vector3,
      end: THREE.Vector3,
      bulge: THREE.Vector3,
    ): { center: THREE.Vector3; radius: number } | null => {
      const ax = start.x,
        ay = start.y;
      const bx = end.x,
        by = end.y;
      const cx = bulge.x,
        cy = bulge.y;

      const d = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
      if (Math.abs(d) < 1e-10) {
        return null;
      }

      const ux =
        ((ax * ax + ay * ay) * (by - cy) +
          (bx * bx + by * by) * (cy - ay) +
          (cx * cx + cy * cy) * (ay - by)) /
        d;
      const uy =
        ((ax * ax + ay * ay) * (cx - bx) +
          (bx * bx + by * by) * (ax - cx) +
          (cx * cx + cy * cy) * (bx - ax)) /
        d;

      const center = new THREE.Vector3(ux, uy, 0);
      const radius = Math.sqrt((ax - ux) ** 2 + (ay - uy) ** 2);

      return { center, radius };
    },
    [],
  );

  const create3PointArcPreview = useCallback(
    (
      start: THREE.Vector3,
      end: THREE.Vector3,
      bulge: THREE.Vector3,
    ): Line2 | null => {
      const arc = calculateArcFromThreePoints(start, end, bulge);
      if (!arc) {
        const s3d = sketchTo3DRef.current(
          start.x,
          start.y,
          SKETCH_PLANE_Z_LIFT_MM,
        );
        const b3d = sketchTo3DRef.current(
          bulge.x,
          bulge.y,
          SKETCH_PLANE_Z_LIFT_MM,
        );
        const e3d = sketchTo3DRef.current(end.x, end.y, SKETCH_PLANE_Z_LIFT_MM);
        const positions = [
          s3d.x,
          s3d.y,
          s3d.z,
          b3d.x,
          b3d.y,
          b3d.z,
          e3d.x,
          e3d.y,
          e3d.z,
        ];
        return createLine2FromPoints(positions, COLORS.preview, 1.5);
      }

      const { center, radius } = arc;
      const startAngle = Math.atan2(start.y - center.y, start.x - center.x);
      const endAngle = Math.atan2(end.y - center.y, end.x - center.x);
      const bulgeAngle = Math.atan2(bulge.y - center.y, bulge.x - center.x);

      let angleDiff = endAngle - startAngle;
      while (angleDiff < 0) angleDiff += Math.PI * 2;
      while (angleDiff > Math.PI * 2) angleDiff -= Math.PI * 2;

      let bulgeOnArc = bulgeAngle - startAngle;
      while (bulgeOnArc < 0) bulgeOnArc += Math.PI * 2;
      while (bulgeOnArc > Math.PI * 2) bulgeOnArc -= Math.PI * 2;

      const useShortArc = bulgeOnArc <= angleDiff;
      const sweepAngle = useShortArc ? angleDiff : -(Math.PI * 2 - angleDiff);

      const segments = getAdaptiveSegments(
        camera,
        renderer,
        radius,
        Math.abs(sweepAngle),
      );
      const positions: number[] = [];
      for (let i = 0; i <= segments; i++) {
        const t = i / segments;
        const angle = startAngle + sweepAngle * t;
        const sx = center.x + Math.cos(angle) * radius;
        const sy = center.y + Math.sin(angle) * radius;
        const p3d = sketchTo3DRef.current(sx, sy, SKETCH_PLANE_Z_LIFT_MM);
        positions.push(p3d.x, p3d.y, p3d.z);
      }

      return createLine2FromPoints(positions, COLORS.preview, 1.5);
    },
    [calculateArcFromThreePoints, camera, renderer, sketchTo3DRef],
  );

  const handleLineDraw = useCallback(
    async (event: MouseEvent, point: THREE.Vector3) => {
      const now = Date.now();

      if (event.type === "mousedown") {
        if (isChaining && chainStartPointRef.current) {
          const timeSinceLastClick = now - lastClickTimeRef.current;
          if (timeSinceLastClick < DOUBLE_CLICK_THRESHOLD) {
            cleanupDrawingPreview();
            setIsChaining(false);
            chainStartPointRef.current = null;
            chainStartPointIdRef.current = null;
            chainStartIsExistingRef.current = false;
            lastClickTimeRef.current = 0;
            return;
          }
        }

        lastClickTimeRef.current = now;

        if (!isChaining) {
          pushSketchUndo();
          const { id: p1Id, isExisting: p1IsExisting } =
            getOrCreatePoint(point);
          const p1Prim = activeSketch?.primitives.find((p) => p.id === p1Id);
          const actualP1 =
            p1Prim && isSketchPoint(p1Prim)
              ? new THREE.Vector3(p1Prim.x, p1Prim.y, 0)
              : point.clone();
          chainStartPointRef.current = actualP1;
          chainStartPointIdRef.current = p1Id;
          chainStartIsExistingRef.current = p1IsExisting;
          chainStartSnapRef.current = lastSnapRef.current;
          setIsChaining(true);
        } else if (chainStartPointRef.current) {
          pushSketchUndo();
          const startPoint = chainStartPointRef.current.clone();
          const { id: p2Id, isExisting: p2IsExisting } =
            getOrCreatePoint(point);

          const p2Prim = activeSketch?.primitives.find((p) => p.id === p2Id);
          const actualP2 =
            p2Prim && isSketchPoint(p2Prim)
              ? new THREE.Vector3(p2Prim.x, p2Prim.y, 0)
              : point.clone();

          if (p2Id !== chainStartPointIdRef.current) {
            const lineId = generateId("ln");
            const line: SketchLine = {
              id: lineId,
              type: "line",
              p1Id: chainStartPointIdRef.current!,
              p2Id,
            };
            addPrimitive(line);

            // Auto-constraint priority: H/V → perpendicular → tangent → coincident.
            // Ctrl suppresses all; snapping to an existing endpoint suppresses H/V (the
            // existing geometry already pins the orientation).
            const suppressAuto = ctrlHeldRef.current;
            const suppressHV =
              suppressAuto || p2IsExisting || chainStartIsExistingRef.current;

            let hvApplied = false;
            if (!suppressHV) {
              const hvSketchResult = await autoApplyHVConstraint(
                lineId,
                startPoint,
                actualP2,
              );
              hvApplied = hvSketchResult !== null;
            }

            let perpApplied = false;
            if (!suppressAuto && !hvApplied) {
              perpApplied = await autoApplyPerpendicularConstraint(
                lineId,
                startPoint,
                actualP2,
              );
            }

            if (!suppressAuto && !hvApplied && !perpApplied) {
              await autoApplyTangentConstraint(lineId, startPoint, actualP2);
            }

            if (!suppressAuto) {
              await autoApplyCoincidentConstraint(
                chainStartPointIdRef.current!,
                chainStartIsExistingRef.current,
                chainStartSnapRef.current,
              );
              await autoApplyCoincidentConstraint(
                p2Id,
                p2IsExisting,
                lastSnapRef.current,
              );
            }

            const solvedSketch = await solveSketch();

            const finalSketch = solvedSketch;
            let finalP2 = actualP2.clone();
            if (finalSketch) {
              const solvedPoint = finalSketch.primitives.find(
                (p) => p.id === p2Id,
              );
              if (solvedPoint && isSketchPoint(solvedPoint)) {
                finalP2 = new THREE.Vector3(solvedPoint.x, solvedPoint.y, 0);
              }
            }

            const lineLength = startPoint.distanceTo(finalP2);
            const mid2D = new THREE.Vector3()
              .addVectors(startPoint, finalP2)
              .multiplyScalar(0.5);
            const midpoint = sketchTo3DRef.current(mid2D.x, mid2D.y, 0);
            setPendingLineDimension({
              lineId,
              p1: startPoint.clone(),
              p2: finalP2.clone(),
              length: lineLength,
              midpoint,
            });

            // Chain continues from the post-solve position so subsequent constraints
            // are evaluated against the actual placement, not the cursor target.
            chainStartPointRef.current = finalP2.clone();
            chainStartPointIdRef.current = p2Id;
            chainStartIsExistingRef.current = p2IsExisting;
            chainStartSnapRef.current = lastSnapRef.current;
          }
        }
      } else if (event.type === "mousemove") {
        if (!isChaining || !chainStartPointRef.current) return;

        cleanupDrawingPreview();
        const preview = createLinePreview(
          chainStartPointRef.current,
          point,
          sketchTo3DRef.current,
        );
        if (scene) {
          scene.add(preview);
          previewObjectRef.current = preview;
          requestRender();
        }
      }
    },
    [
      scene,
      cleanupDrawingPreview,
      getOrCreatePoint,
      addPrimitive,
      solveSketch,
      generateId,
      isChaining,
      autoApplyHVConstraint,
      autoApplyCoincidentConstraint,
      autoApplyPerpendicularConstraint,
      autoApplyTangentConstraint,
      activeSketch,
      pushSketchUndo,
      DOUBLE_CLICK_THRESHOLD,
      ctrlHeldRef,
      lastSnapRef,
      sketchTo3DRef,
      requestRender,
    ],
  );

  const handleRectangleDraw = useCallback(
    async (event: MouseEvent, point: THREE.Vector3) => {
      if (event.type === "mousedown") {
        isDrawingRef.current = true;
        rectStartRef.current = point.clone();
      } else if (event.type === "mousemove") {
        if (!isDrawingRef.current || !rectStartRef.current) return;

        cleanupDrawingPreview();
        const preview = createRectanglePreview(
          rectStartRef.current,
          point,
          sketchTo3DRef.current,
        );
        if (scene) {
          scene.add(preview);
          previewObjectRef.current = preview;
          requestRender();
        }
      } else if (event.type === "mouseup") {
        if (!isDrawingRef.current || !rectStartRef.current) return;

        cleanupDrawingPreview();

        const start = rectStartRef.current;
        const width = Math.abs(point.x - start.x);
        const height = Math.abs(point.y - start.y);

        if (width > 0.05 && height > 0.05) {
          const minX = Math.min(start.x, point.x);
          const maxX = Math.max(start.x, point.x);
          const minY = Math.min(start.y, point.y);
          const maxY = Math.max(start.y, point.y);

          pushSketchUndo();

          const blId = generateId("pt");
          const brId = generateId("pt");
          const trId = generateId("pt");
          const tlId = generateId("pt");

          const blPt: SketchPoint = {
            id: blId,
            type: "point",
            x: minX,
            y: minY,
          };
          const brPt: SketchPoint = {
            id: brId,
            type: "point",
            x: maxX,
            y: minY,
          };
          const trPt: SketchPoint = {
            id: trId,
            type: "point",
            x: maxX,
            y: maxY,
          };
          const tlPt: SketchPoint = {
            id: tlId,
            type: "point",
            x: minX,
            y: maxY,
          };

          addPrimitive(blPt);
          addPrimitive(brPt);
          addPrimitive(trPt);
          addPrimitive(tlPt);

          const bottomId = generateId("ln");
          const rightId = generateId("ln");
          const topId = generateId("ln");
          const leftId = generateId("ln");

          const bottomLine: SketchLine = {
            id: bottomId,
            type: "line",
            p1Id: blId,
            p2Id: brId,
          };
          const rightLine: SketchLine = {
            id: rightId,
            type: "line",
            p1Id: brId,
            p2Id: trId,
          };
          const topLine: SketchLine = {
            id: topId,
            type: "line",
            p1Id: trId,
            p2Id: tlId,
          };
          const leftLine: SketchLine = {
            id: leftId,
            type: "line",
            p1Id: tlId,
            p2Id: blId,
          };

          addPrimitive(bottomLine);
          addPrimitive(rightLine);
          addPrimitive(topLine);
          addPrimitive(leftLine);

          const hBottom: SketchConstraint = {
            id: generateId("const"),
            type: "horizontal",
            primitiveIds: [bottomId],
            driving: true,
          };
          const hTop: SketchConstraint = {
            id: generateId("const"),
            type: "horizontal",
            primitiveIds: [topId],
            driving: true,
          };
          const vRight: SketchConstraint = {
            id: generateId("const"),
            type: "vertical",
            primitiveIds: [rightId],
            driving: true,
          };
          const vLeft: SketchConstraint = {
            id: generateId("const"),
            type: "vertical",
            primitiveIds: [leftId],
            driving: true,
          };

          await addConstraintAndSolve(hBottom);
          await addConstraintAndSolve(hTop);
          await addConstraintAndSolve(vRight);
          await addConstraintAndSolve(vLeft);

          await solveSketch();
        }

        isDrawingRef.current = false;
        rectStartRef.current = null;
      }
    },
    [
      scene,
      cleanupDrawingPreview,
      addPrimitive,
      addConstraintAndSolve,
      solveSketch,
      generateId,
      pushSketchUndo,
      sketchTo3DRef,
      requestRender,
    ],
  );

  const handleCircleDraw = useCallback(
    async (event: MouseEvent, point: THREE.Vector3) => {
      if (event.type === "mousedown") {
        isDrawingRef.current = true;
        centerPointRef.current = point.clone();
      } else if (event.type === "mousemove") {
        if (!isDrawingRef.current || !centerPointRef.current) return;

        cleanupDrawingPreview();
        const radius = centerPointRef.current.distanceTo(point);
        const preview = createCirclePreview(
          centerPointRef.current,
          radius,
          sketchTo3DRef.current,
          camera,
          renderer,
        );
        if (scene) {
          scene.add(preview);
          previewObjectRef.current = preview;
          requestRender();
        }
      } else if (event.type === "mouseup") {
        if (!isDrawingRef.current || !centerPointRef.current) return;

        cleanupDrawingPreview();

        const radius = centerPointRef.current.distanceTo(point);
        if (radius > 0.1) {
          pushSketchUndo();
          const { id: centerId } = getOrCreatePoint(centerPointRef.current);

          const circle: SketchCircle = {
            id: generateId("cir"),
            type: "circle",
            centerId,
            radius,
          };
          addPrimitive(circle);

          await solveSketch();
        }

        isDrawingRef.current = false;
        centerPointRef.current = null;
      }
    },
    [
      scene,
      cleanupDrawingPreview,
      camera,
      renderer,
      getOrCreatePoint,
      addPrimitive,
      solveSketch,
      generateId,
      pushSketchUndo,
      sketchTo3DRef,
      requestRender,
    ],
  );

  const handleArcDraw = useCallback(
    async (event: MouseEvent, point: THREE.Vector3) => {
      if (event.type === "mousedown") {
        if (arcStepRef.current === 0) {
          arcStartPointRef.current = point.clone();
          arcStepRef.current = 1;
        } else if (arcStepRef.current === 1) {
          arcEndPointRef.current = point.clone();
          arcStepRef.current = 2;
        } else if (arcStepRef.current === 2) {
          cleanupDrawingPreview();

          if (arcStartPointRef.current && arcEndPointRef.current) {
            const arcSpec = calculateArcFromThreePoints(
              arcStartPointRef.current,
              arcEndPointRef.current,
              point,
            );

            if (arcSpec) {
              pushSketchUndo();
              const { center, radius } = arcSpec;
              const { id: centerId } = getOrCreatePoint(center);
              const { id: startId } = getOrCreatePoint(
                arcStartPointRef.current,
              );
              const { id: endId } = getOrCreatePoint(arcEndPointRef.current);

              const startAngle = Math.atan2(
                arcStartPointRef.current.y - center.y,
                arcStartPointRef.current.x - center.x,
              );
              const endAngle = Math.atan2(
                arcEndPointRef.current.y - center.y,
                arcEndPointRef.current.x - center.x,
              );
              const bulgeAngle = Math.atan2(
                point.y - center.y,
                point.x - center.x,
              );

              let angleDiff = endAngle - startAngle;
              while (angleDiff < 0) angleDiff += Math.PI * 2;
              while (angleDiff > Math.PI * 2) angleDiff -= Math.PI * 2;

              let bulgeOffset = bulgeAngle - startAngle;
              while (bulgeOffset < 0) bulgeOffset += Math.PI * 2;
              while (bulgeOffset > Math.PI * 2) bulgeOffset -= Math.PI * 2;

              const bulgeOnCCW = bulgeOffset <= angleDiff;

              const arc: SketchArc = {
                id: generateId("arc"),
                type: "arc",
                centerId,
                startId: bulgeOnCCW ? startId : endId,
                endId: bulgeOnCCW ? endId : startId,
                radius,
              };
              addPrimitive(arc);
              await solveSketch();
            }
          }

          arcStepRef.current = 0;
          arcStartPointRef.current = null;
          arcEndPointRef.current = null;
        }
      } else if (event.type === "mousemove") {
        cleanupDrawingPreview();

        if (arcStepRef.current === 1 && arcStartPointRef.current) {
          const preview = createLinePreview(
            arcStartPointRef.current,
            point,
            sketchTo3DRef.current,
          );
          if (scene) {
            scene.add(preview);
            previewObjectRef.current = preview;
            requestRender();
          }
        } else if (
          arcStepRef.current === 2 &&
          arcStartPointRef.current &&
          arcEndPointRef.current
        ) {
          const preview = create3PointArcPreview(
            arcStartPointRef.current,
            arcEndPointRef.current,
            point,
          );
          if (scene && preview) {
            scene.add(preview);
            previewObjectRef.current = preview;
            requestRender();
          }
        }
      }
    },
    [
      scene,
      cleanupDrawingPreview,
      create3PointArcPreview,
      calculateArcFromThreePoints,
      getOrCreatePoint,
      addPrimitive,
      solveSketch,
      generateId,
      pushSketchUndo,
      sketchTo3DRef,
      requestRender,
    ],
  );

  const handlePointDraw = useCallback(
    async (event: MouseEvent, point: THREE.Vector3) => {
      if (event.type === "mousedown") {
        pushSketchUndo();
        const newPoint: SketchPoint = {
          id: generateId("pt"),
          type: "point",
          x: point.x,
          y: point.y,
          fixed: false,
        };
        addPrimitive(newPoint);
        await solveSketch();
      }
    },
    [addPrimitive, solveSketch, generateId, pushSketchUndo],
  );

  const cancelCurrentOperation = useCallback(() => {
    cleanupDrawingPreview();
    setPendingLineDimension(null);

    if (isChaining) {
      setIsChaining(false);
      chainStartPointRef.current = null;
      chainStartPointIdRef.current = null;
      chainStartIsExistingRef.current = false;
      lastClickTimeRef.current = 0;
    }

    isDrawingRef.current = false;
    centerPointRef.current = null;
    rectStartRef.current = null;

    arcStepRef.current = 0;
    arcStartPointRef.current = null;
    arcEndPointRef.current = null;
  }, [cleanupDrawingPreview, isChaining]);

  const clearPendingLineDimension = useCallback(() => {
    setPendingLineDimension(null);
  }, []);

  const applyLineLengthConstraint = useCallback(
    async (lineId: string, length: number) => {
      pushSketchUndo();
      const constraint: SketchConstraint = {
        id: generateId("const"),
        type: "distance",
        primitiveIds: [lineId],
        value: length,
        driving: true,
      };
      const result = await addConstraintAndSolve(constraint);
      showConstraintFeedback(result.status);
      clearPendingLineDimension();
    },
    [
      generateId,
      addConstraintAndSolve,
      clearPendingLineDimension,
      pushSketchUndo,
      showConstraintFeedback,
    ],
  );

  const isDrawingActive = useCallback(() => {
    return isChaining || isDrawingRef.current || arcStepRef.current > 0;
  }, [isChaining]);

  const getChainStartPoint = useCallback(() => chainStartPointRef.current, []);

  return {
    isChaining,
    pendingLineDimension,
    handleLineDraw,
    handleRectangleDraw,
    handleCircleDraw,
    handleArcDraw,
    handlePointDraw,
    cancelCurrentOperation,
    clearPendingLineDimension,
    applyLineLengthConstraint,
    cleanupDrawingPreview,
    isDrawingActive,
    getChainStartPoint,
  };
}
