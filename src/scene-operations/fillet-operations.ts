import * as THREE from "three";
import { Brep } from "../geometry";
import { OccWorkerClient } from "../services/OccWorkerClient";
import type { WorkerGeometryResult } from "../workers/occ-worker-types";
import { toVec3, toEulerJSON } from "../vectorHelpers";
import { Result, ok, err } from "./result";
import { buildGeometryResult } from "./geometry-result";

export interface FilletResult {
  brep: Brep;
  positionOffset: { x: number; y: number; z: number };
  edgeGeometry?: THREE.BufferGeometry | undefined;
  vertexPositions?: Float32Array | undefined;
  occBrep?: string | undefined;
  faceGeometry?: THREE.BufferGeometry | undefined;
}

// If occBrep is provided, deserializes it instead of reconstructing from
// tessellated triangles, preserving analytic geometry for correct results.
export async function filletBRep(
  brep: Brep,
  position: THREE.Vector3,
  edgeIndices: number[],
  radius: number,
  occBrep?: string,
  rotation?: THREE.Euler,
): Promise<Result<FilletResult>> {
  try {
    const client = OccWorkerClient.getInstance();
    const raw = await client.send<WorkerGeometryResult>({
      type: "fillet",
      payload: {
        brepJson: brep.toJSON(),
        position: toVec3(position),
        edgeIndices,
        radius,
        occBrep,
        rotation: rotation ? toEulerJSON(rotation) : undefined,
      },
    });

    return ok(buildGeometryResult(raw));
  } catch (error) {
    return err(error instanceof Error ? error.message : String(error));
  }
}

export async function chamferBRep(
  brep: Brep,
  position: THREE.Vector3,
  edgeIndices: number[],
  distance: number,
  occBrep?: string,
  rotation?: THREE.Euler,
): Promise<Result<FilletResult>> {
  try {
    const client = OccWorkerClient.getInstance();
    const raw = await client.send<WorkerGeometryResult>({
      type: "chamfer",
      payload: {
        brepJson: brep.toJSON(),
        position: toVec3(position),
        edgeIndices,
        distance,
        occBrep,
        rotation: rotation ? toEulerJSON(rotation) : undefined,
      },
    });

    return ok(buildGeometryResult(raw));
  } catch (error) {
    return err(error instanceof Error ? error.message : String(error));
  }
}
