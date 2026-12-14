import type { ClipPath, Point } from '@scrypted/types';

// x y w h
export type BoundingBox = [number, number, number, number];
/**
 * Checks if a line segment intersects with another line segment
 */
function lineIntersects(
    [x1, y1]: Point,
    [x2, y2]: Point,
    [x3, y3]: Point,
    [x4, y4]: Point
): boolean {
    // Calculate the denominators for intersection check
    const denom = (y4 - y3) * (x2 - x1) - (x4 - x3) * (y2 - y1);
    if (denom === 0) return false; // Lines are parallel

    const ua = ((x4 - x3) * (y1 - y3) - (y4 - y3) * (x1 - x3)) / denom;
    const ub = ((x2 - x1) * (y1 - y3) - (y2 - y1) * (x1 - x3)) / denom;

    // Check if intersection point lies within both line segments
    return ua >= 0 && ua <= 1 && ub >= 0 && ub <= 1;
}

/**
 * Checks if a point is inside a polygon using ray casting algorithm
 */
function pointInPolygon([x, y]: Point, polygon: ClipPath): boolean {
    let inside = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const [xi, yi] = polygon[i];
        const [xj, yj] = polygon[j];

        const intersect = ((yi > y) !== (yj > y)) &&
            (x < (xj - xi) * (y - yi) / (yj - yi) + xi);

        if (intersect) inside = !inside;
    }
    return inside;
}

/**
 * Converts a bounding box to an array of its corner points
 */
function boundingBoxToPoints([x, y, w, h]: BoundingBox): Point[] {
    return [
        [x, y],         // top-left
        [x + w, y],     // top-right
        [x + w, y + h], // bottom-right
        [x, y + h]      // bottom-left
    ];
}

/**
 * Checks if a polygon intersects with a bounding box
 */
export function polygonIntersectsBoundingBox(polygon: ClipPath, boundingBox: BoundingBox): boolean {
    // Get bounding box corners
    const boxPoints = boundingBoxToPoints(boundingBox);

    // Check if any polygon edge intersects with any bounding box edge
    for (let i = 0; i < polygon.length; i++) {
        const nextI = (i + 1) % polygon.length;
        const polygonPoint1 = polygon[i];
        const polygonPoint2 = polygon[nextI];

        // Check against all bounding box edges
        for (let j = 0; j < boxPoints.length; j++) {
            const nextJ = (j + 1) % boxPoints.length;
            const boxPoint1 = boxPoints[j];
            const boxPoint2 = boxPoints[nextJ];

            if (lineIntersects(polygonPoint1, polygonPoint2, boxPoint1, boxPoint2)) {
                return true;
            }
        }
    }

    // If no edges intersect, check if either shape contains a point from the other
    if (pointInPolygon(polygon[0], boxPoints) || pointInPolygon(boxPoints[0], polygon))
        return true;
    return false;
}

/**
 * Checks if a line segment enters the open interior of a bounding box.
 * Touching the box boundary does not count.
 */
function segmentIntersectsBoxInterior(
    x1: number,
    y1: number,
    x2: number,
    y2: number,
    [x, y, w, h]: BoundingBox
): boolean {
    const right = x + w;
    const bottom = y + h;

    // Reject segments whose bounds do not overlap the box interior.
    if (Math.max(x1, x2) <= x || Math.min(x1, x2) >= right ||
        Math.max(y1, y2) <= y || Math.min(y1, y2) >= bottom)
        return false;

    // Clip the segment to the box with Liang-Barsky. The clip interval only
    // needs to be non-empty, so open bounds are compared strictly.
    let tMin = 0;
    let tMax = 1;

    const dx = x2 - x1;
    if (dx === 0) {
        if (!(x < x1 && x1 < right))
            return false;
    }
    else {
        let a = (x - x1) / dx;
        let b = (right - x1) / dx;
        if (a > b)
            [a, b] = [b, a];
        if (a >= tMax || b <= tMin)
            return false;
        tMin = Math.max(tMin, a);
        tMax = Math.min(tMax, b);
    }

    const dy = y2 - y1;
    if (dy === 0) {
        if (!(y < y1 && y1 < bottom))
            return false;
    }
    else {
        let a = (y - y1) / dy;
        let b = (bottom - y1) / dy;
        if (a > b)
            [a, b] = [b, a];
        if (a >= tMax || b <= tMin)
            return false;
        tMin = Math.max(tMin, a);
        tMax = Math.min(tMax, b);
    }

    return true;
}

/**
 * Checks if a polygon completely contains a bounding box
 */
export function polygonContainsBoundingBox(polygon: ClipPath, boundingBox: BoundingBox): boolean {
    // Checking only the box corners is wrong for concave polygons: a notch can
    // pass through the box while all four corners remain inside the polygon.
    // If no polygon edge crosses the box interior, the whole interior lies on
    // one side of the polygon boundary, so a single point test decides it.
    const [x, y, w, h] = boundingBox;
    for (let i = 0; i < polygon.length; i++) {
        const [x1, y1] = polygon[i];
        const [x2, y2] = polygon[(i + 1) % polygon.length];
        if (segmentIntersectsBoxInterior(x1, y1, x2, y2, boundingBox))
            return false;
    }

    return pointInPolygon([x + w / 2, y + h / 2], polygon);
}


export function normalizeBox(box: BoundingBox, dims: Point): BoundingBox {
    return [box[0] / dims[0], box[1] / dims[1], box[2] / dims[0], box[3] / dims[1]];
}

export function fixLegacyClipPath(clipPath: ClipPath): ClipPath {
    if (!clipPath)
        return undefined!;

    // if any value is over abs 2, then divide by 100.
    // this is a workaround for the old scrypted bug where the path was not normalized.
    // this is a temporary workaround until the path is normalized in the UI.
    let needNormalize = false;
    for (const p of clipPath) {
        for (const c of p) {
            if (Math.abs(c) >= 2)
                needNormalize = true;
        }
    }

    if (!needNormalize)
        return clipPath;

    return clipPath.map(p => p.map(c => c / 100)) as ClipPath;
}
