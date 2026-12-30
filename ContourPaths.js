// Path creation for the "Create Contour Gcode" command
// 1. the grey image is reduced to a few levels (for pockets at the average height of their pixels), the borders between the levels are converted to vector outlines (lines and
//    bezier curves as in an svg)
// 2. a multi level mesh is created from the outlines for the 3d view
// 3. the tool paths are created layer by layer from the outlines: clearing with the clear tool, clearing of the areas the
//    clear tool can not reach with the contour tool and finally the contour itself
// All coordinates are in mm with y pointing down as in the image. Layer 0 is the topmost one. The region of a layer is the
// area which is removed in it, thus the region of a layer always contains the regions of all lower layers.
// Outlines are closed and oriented such that (-dy, dx) points into the region.

const CURVE_TOLERANCE = .0025;      // max distance of the line segments to the curves
const MAX_CURVE_TURN = .6;         // larger changes of the direction (in radians) are corners and not part of a curve
const PATH_TOLERANCE = .01;         // max deviation when removing unneeded path points
const MAX_FIELD_CELLS = 2e6;

// ----------------------------------------------------------------------------------------
// vectorization
// ----------------------------------------------------------------------------------------

// Returns the closed lines at which the values (row by row on a regular grid) change from negative to positive.
// The values at the border of the grid have to be negative
function getIsoLines(values, cols, rows){
    // crossings are identified by the grid edge they are on: 2 * index for the edge to the right, +1 for the edge downwards
    // next contains the following edge + 1, 0 if there is none
    const next = new Int32Array(2 * cols * rows);
    const starts = [];
    for(let y = 0; y < rows - 1; ++y){
        let b = values[y * cols] >= 0, c = values[(y + 1) * cols] >= 0;
        for(let x = 0; x < cols - 1; ++x){
            const i = y * cols + x;
            const a = b, d = c;
            b = values[i + 1] >= 0, c = values[i + cols + 1] >= 0;
            if(a == b && b == c && c == d) continue;
            const edges = [2 * i, 2 * (i + 1) + 1, 2 * (i + cols), 2 * i + 1];
            const leaving = [a && !b, b && !c, c && !d, d && !a];
            const entering = [!a && b, !b && c, !c && d, !d && a];
            const isSaddle = a == c && b == d;
            const connected = isSaddle && values[i] + values[i + 1] + values[i + cols] + values[i + cols + 1] >= 0;
            for(let e = 0; e < 4; ++e){
                if(!leaving[e]) continue;
                const to = isSaddle ? (e + (connected ? 1 : 3)) % 4 : entering.indexOf(true);
                next[edges[e]] = edges[to] + 1;
                starts.push(edges[e]);
            }
        }
    }
    const lines = [];
    for(const start of starts){
        if(!next[start]) continue;
        const line = [];
        for(let edge = start; next[edge];){
            const i = edge >> 1, j = edge & 1 ? i + cols : i + 1;
            const t = values[i] / (values[i] - values[j]);
            const x = i % cols, y = Math.floor(i / cols);
            line.push(edge & 1 ? new Point2D(x, y + t) : new Point2D(x + t, y));
            const following = next[edge] - 1;
            next[edge] = 0;
            edge = following;
        }
        lines.push(line);
    }
    return lines;
}

function getArea(line){
    let area = 0;
    for(let i = 0; i < line.length; ++i){
        const a = line[i], b = line[(i + 1) % line.length];
        area += a.x * b.y - b.x * a.y;
    }
    return area / 2;
}

function segmentDistance2(p, a, b){
    const dx = b.x - a.x, dy = b.y - a.y, dz = (b.z || 0) - (a.z || 0);
    const px = p.x - a.x, py = p.y - a.y, pz = (p.z || 0) - (a.z || 0);
    const l = dx * dx + dy * dy + dz * dz;
    const t = l > 0 ? Math.max(0, Math.min(1, (px * dx + py * dy + pz * dz) / l)) : 0;
    return (px - t * dx) ** 2 + (py - t * dy) ** 2 + (pz - t * dz) ** 2;
}

// Douglas Peucker. Returns the indices of the points to keep, works for 2d and 3d points
function simplifyIndices(points, tolerance, closed){
    const n = points.length;
    if(n < 3) return points.map((p, i) => i);
    const keep = new Uint8Array(n + 1);
    const stack = [];
    const at = i => points[i % n];
    if(closed){
        const farthest = from => {
            let best = 0, bestDist = -1;
            for(let i = 0; i < n; ++i){
                const d = distance2(from, points[i]);
                if(d > bestDist) best = i, bestDist = d;
            }
            return best;
        };
        // the points farthest away from each other are likely corners
        const a = farthest(points[0]), b = farthest(points[a]);
        const first = Math.min(a, b), last = Math.max(a, b);
        keep[first] = keep[last] = 1;
        stack.push([first, last], [last, first + n]);
    }
    else{
        keep[0] = keep[n - 1] = 1;
        stack.push([0, n - 1]);
    }
    while(stack.length){
        const [start, end] = stack.pop();
        let best = -1, bestDist = tolerance * tolerance;
        for(let i = start + 1; i < end; ++i){
            const d = segmentDistance2(at(i), at(start), at(end));
            if(d > bestDist) best = i, bestDist = d;
        }
        if(best < 0) continue;
        keep[best % n] = 1;
        stack.push([start, best], [best, end]);
    }
    return points.map((p, i) => i).filter(i => keep[i]);
}

function simplify(points, tolerance, closed){
    return simplifyIndices(points, tolerance, closed).map(i => points[i]);
}

// Outlines of images without antialiasing are staircases: they cross the pixel grid always at the same position
function hasHardEdges(line){
    const counts = new Array(26).fill(0);
    for(const p of line){
        const t = p.x % 1 + p.y % 1;    // one of both is always 0
        ++counts[Math.round(Math.min(t, 1 - t) * 50)];
    }
    counts.sort((a, b) => b - a);
    return counts[0] + counts[1] + counts[2] > .9 * line.length;
}

// Reduces a staircase to the centers of its steps, which are very close to the original shape. Long steps next to short ones
// are straight parts of the shape, thus only their ends are removed
// Returns the kept indices
function getStepCenters(line){
    const n = line.length;
    const isStraight = i => {
        const a = line[i % n], b = line[(i + 1) % n];
        return Math.abs(a.x - b.x) < 1e-3 || Math.abs(a.y - b.y) < 1e-3;
    };
    let first = 0;
    while(first < n && isStraight(first)) ++first;
    if(first == n) return line.map((p, i) => i);
    const steps = [];   // first index and length
    for(let i = 1; i <= n; ++i){
        const start = first + i;
        let end = start;
        while(end < first + n && isStraight(end)) ++end;
        steps.push({start: start, length: end - start});
        i += end - start;
    }
    const res = [];
    steps.forEach((s, i) => {
        const before = steps[(i + steps.length - 1) % steps.length].length + 1, after = steps[(i + 1) % steps.length].length + 1;
        const from = s.start + before / 2, to = s.start + s.length - after / 2;
        if(s.length + 1 <= 2 * Math.max(before, after) || to - from < 2) res.push((s.start + s.length / 2) % n);
        else for(let j = Math.ceil(from); j <= to; ++j) res.push(j % n);
    });
    return res.sort((a, b) => a - b);
}

// Checks if the direction of the outline really changes at the point with the given index or if it is a part of a larger curve
// angle is the change of direction in the simplified outline, reach the distance in pixels to look at
function isSharp(line, index, angle, reach, noise){
    const n = line.length, p = line[index];
    let a = index, b = index;
    while(b - a < n - 2 && distance2(p, line[(a + n) % n]) < reach * reach) --a;
    while(b - a < n - 2 && distance2(p, line[b % n]) < reach * reach) ++b;
    let height = 0;
    for(let i = a + 1; i < b; ++i)
        height = Math.max(height, segmentDistance2(line[(i + n) % n], line[(a + n) % n], line[b % n]));
    return Math.sqrt(height) > .5 * reach * Math.sin(angle / 2) + noise;
}

// Direction of a point list at the given index, calculated with a parabola fitted to all points closer than window
function getTangent(points, index, window){
    const p = points[index];
    let start = index, end = index, before = 0, after = 0;
    const dists = [0];
    while(start > 0 && (before < window || index - start < 2)) dists.unshift(-(before += Math.sqrt(distance2(points[start], points[--start]))));
    while(end < points.length - 1 && (after < window || end - index < 2)) dists.push(after += Math.sqrt(distance2(points[end], points[++end])));
    if(end - start < 3){
        const a = points[start], b = points[end], l = Math.sqrt(distance2(a, b)) || 1;
        return new Point2D((b.x - a.x) / l, (b.y - a.y) / l);
    }
    // least squares for a + b * t + c * t^2 with t being the distance along the points
    let s0 = 0, s1 = 0, s2 = 0, s3 = 0, s4 = 0, x0 = 0, x1 = 0, x2 = 0, y0 = 0, y1 = 0, y2 = 0;
    for(let i = start; i <= end; ++i){
        const t = dists[i - start], x = points[i].x - p.x, y = points[i].y - p.y;
        s0 += 1, s1 += t, s2 += t * t, s3 += t ** 3, s4 += t ** 4;
        x0 += x, x1 += x * t, x2 += x * t * t, y0 += y, y1 += y * t, y2 += y * t * t;
    }
    const solve = (v0, v1, v2) => s0 * (v1 * s4 - s3 * v2) - v0 * (s1 * s4 - s3 * s2) + s2 * (s1 * v2 - v1 * s2);
    const det = s0 * (s2 * s4 - s3 * s3) - s1 * (s1 * s4 - s3 * s2) + s2 * (s1 * s3 - s2 * s2);
    const x = solve(x0, x1, x2) / det, y = solve(y0, y1, y2) / det, l = Math.hypot(x, y) || 1;
    return new Point2D(x / l, y / l);
}

// Fits bezier curves to the points with least squares (Schneider, 1990) and adds them to segments
// startDir and endDir are the directions of the curve at its ends
function fitCurve(points, startDir, endDir, tolerance, window, segments){
    const n = points.length, a = points[0], d = points[n - 1];
    let straight = 0;
    for(const p of points) straight = Math.max(straight, segmentDistance2(p, a, d));
    const chord = Math.sqrt(distance2(a, d));
    const along = (dir) => chord > 0 ? (dir.x * (d.x - a.x) + dir.y * (d.y - a.y)) / chord : -1;
    // the direction has to stay the same at the ends to not create corners
    if(n < 3 || (straight < tolerance * tolerance && along(startDir) > .9998 && along(endDir) > .9998)){
        segments.push([d]);
        return;
    }
    const params = [0];
    for(let i = 1; i < n; ++i) params.push(params[i - 1] + Math.sqrt(distance2(points[i - 1], points[i])));
    const total = params[n - 1];
    for(let i = 0; i < n; ++i) params[i] /= total;
    let b, c, error, worst, isClose = false;
    const curveAt = t => {
        const s = 1 - t, f = [s * s * s, 3 * s * s * t, 3 * s * t * t, t * t * t];
        return new Point2D(f[0] * a.x + f[1] * b.x + f[2] * c.x + f[3] * d.x, f[0] * a.y + f[1] * b.y + f[2] * c.y + f[3] * d.y);
    };
    for(let iteration = 0; iteration < 6; ++iteration){
        let c00 = 0, c01 = 0, c11 = 0, x0 = 0, x1 = 0;
        for(let i = 0; i < n; ++i){
            const t = params[i], s = 1 - t, b0 = s * s * (1 + 2 * t), b1 = 3 * s * s * t, b2 = 3 * s * t * t, b3 = t * t * (3 - 2 * t);
            const rx = points[i].x - b0 * a.x - b3 * d.x, ry = points[i].y - b0 * a.y - b3 * d.y;
            const ux = startDir.x * b1, uy = startDir.y * b1, vx = -endDir.x * b2, vy = -endDir.y * b2;
            c00 += ux * ux + uy * uy, c01 += ux * vx + uy * vy, c11 += vx * vx + vy * vy;
            x0 += ux * rx + uy * ry, x1 += vx * rx + vy * ry;
        }
        const det = c00 * c11 - c01 * c01;
        let l0 = (x0 * c11 - x1 * c01) / det, l1 = (c00 * x1 - c01 * x0) / det;
        // very different or negative handle lengths lead to loops and small radii
        if(!(l0 > .1 * total && l1 > .1 * total && l0 < total && l1 < total)) l0 = l1 = total / 3;
        b = new Point2D(a.x + l0 * startDir.x, a.y + l0 * startDir.y);
        c = new Point2D(d.x - l1 * endDir.x, d.y - l1 * endDir.y);
        // The errors at the points do not show loops of the curve in between of them
        isClose = true;
        for(let i = 1; i < n && isClose; ++i){
            const limit = 2 * tolerance + Math.min(.5, .25 * Math.sqrt(distance2(points[i - 1], points[i])));
            for(const f of [.25, .5, .75])
                if(segmentDistance2(curveAt(params[i - 1] + f * (params[i] - params[i - 1])), points[i - 1], points[i]) > limit * limit) isClose = false;
        }
        error = 0, worst = n >> 1;
        for(let i = 1; i < n - 1; ++i){
            const t = params[i], s = 1 - t, p = points[i];
            const x = s * s * s * a.x + 3 * s * s * t * b.x + 3 * s * t * t * c.x + t * t * t * d.x - p.x;
            const y = s * s * s * a.y + 3 * s * s * t * b.y + 3 * s * t * t * c.y + t * t * t * d.y - p.y;
            const dx = 3 * (s * s * (b.x - a.x) + 2 * s * t * (c.x - b.x) + t * t * (d.x - c.x));
            const dy = 3 * (s * s * (b.y - a.y) + 2 * s * t * (c.y - b.y) + t * t * (d.y - c.y));
            if(x * x + y * y > error) error = x * x + y * y, worst = i;
            const l = dx * dx + dy * dy;
            if(l > 0) params[i] = Math.max(0, Math.min(1, t - (x * dx + y * dy) / l));     // closest point on the curve
        }
        if(isClose && error < tolerance * tolerance) break;
    }
    if(isClose && (error < tolerance * tolerance || n < 8)){
        segments.push([b, c, d]);
        return;
    }
    if(n < 8){      // there is no useful curve through these points
        for(let i = 1; i < n; ++i) segments.push([points[i]]);
        return;
    }
    const split = Math.max(n >> 2, Math.min(n - 1 - (n >> 2), worst));     // avoiding very short pieces
    const dir = getTangent(points, split, window);
    fitCurve(points.slice(0, split + 1), startDir, dir, tolerance, window, segments);
    fitCurve(points.slice(split), dir, endDir, tolerance, window, segments);
}

// Converts a closed pixel outline to lines and bezier curves.
// Returns {start, segments} with the segments being arrays of 1 (line) or 3 (cubic bezier curve) points, or null for specks
function fitOutline(line){
    if(Math.abs(getArea(line)) < 2) return null;
    const tolerance = hasHardEdges(line) ? .75 : .4;
    let indices = simplifyIndices(line, tolerance, true);
    // corners are cut off in the pixel outline and thus can consist of two points
    for(let i = 0; i < indices.length && indices.length > 3; ++i){
        const j = (i + 1) % indices.length, a = indices[i], b = indices[j];
        if(distance2(line[a], line[b]) > 4) continue;
        indices[i] = (a + (((b - a + line.length) % line.length) >> 1)) % line.length;
        indices.splice(j, 1);
        indices.sort((a, b) => a - b);
    }
    const n = indices.length;
    if(n < 3) return null;
    // moving each corner to the intersection of the best fitting lines of its two sides
    const fits = indices.map((start, i) => {
        let count = (indices[(i + 1) % n] - start + line.length) % line.length;
        const skip = count >= 5 ? 1 : 0;    // the corners themselves are cut off in the pixel outline
        let sx = 0, sy = 0, sxx = 0, sxy = 0, syy = 0, m = 0;
        for(let j = skip; j <= count - skip; ++j, ++m){
            const p = line[(start + j) % line.length];
            sx += p.x, sy += p.y, sxx += p.x * p.x, sxy += p.x * p.y, syy += p.y * p.y;
        }
        const angle = Math.atan2(2 * (sxy - sx * sy / m), (sxx - sx * sx / m) - (syy - sy * sy / m)) / 2;
        return {x: sx / m, y: sy / m, dx: Math.cos(angle), dy: Math.sin(angle)};
    });
    const corners = indices.map((index, i) => {
        const p = line[index], a = fits[(i + n - 1) % n], b = fits[i];
        const det = a.dx * b.dy - a.dy * b.dx;
        const t = ((b.x - a.x) * b.dy - (b.y - a.y) * b.dx) / det;
        const q = new Point2D(a.x + t * a.dx, a.y + t * a.dy);
        if(Math.abs(det) > 1e-6 && distance2(p, q) <= 1) return q;
        const project = f => {
            const s = (p.x - f.x) * f.dx + (p.y - f.y) * f.dy;
            return new Point2D(f.x + s * f.dx, f.y + s * f.dy);
        };
        return lerp(project(a), project(b), .5);
    });
    // only keeping real corners, everything in between are smooth curves
    const sharp = indices.map((index, i) => i).filter(i => {
        const a = corners[(i + n - 1) % n], p = corners[i], b = corners[(i + 1) % n];
        const ux = p.x - a.x, uy = p.y - a.y, vx = b.x - p.x, vy = b.y - p.y;
        // small details of images without antialiasing can not be distinguished from the pixels
        const size = Math.abs(b.x - a.x) + Math.abs(b.y - a.y);
        if(size > 0 && Math.abs(ux * vy - uy * vx) / size < 5 * tolerance) return false;
        const angle = Math.abs(Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy));
        const reach = Math.max(3, Math.min(10, Math.sqrt(Math.min(ux * ux + uy * uy, vx * vx + vy * vy)) / 3));
        return isSharp(line, indices[i], angle, reach, tolerance > .5 ? .5 : .3);
    });
    const isHard = tolerance > .5;
    const window = isHard ? 25 : 5, fitTolerance = isHard ? .75 : .25;
    const segments = [];
    const kept = isHard ? getStepCenters(line) : line.map((p, i) => i);
    const at = i => i % 1 ? lerp(line[Math.floor(i)], line[Math.ceil(i) % line.length], .5) : line[i];
    if(!sharp.length){
        const points = kept.map(at), m = points.length;
        if(m < 4) return null;
        let length = 0;
        points.forEach((p, i) => {length += Math.sqrt(distance2(p, points[(i + 1) % m]));});
        const w = Math.min(window, length / 10), half = m >> 1;
        const dir = getTangent([...points, ...points, ...points], m, w), middle = getTangent([...points, ...points, ...points], m + half, w);
        // a single curve can not describe a closed line
        fitCurve(points.slice(0, half + 1), dir, middle, fitTolerance, w, segments);
        fitCurve([...points.slice(half), points[0]], middle, dir, fitTolerance, w, segments);
        return {start: points[0], segments: segments};
    }
    sharp.forEach((i, k) => {
        const j = sharp[(k + 1) % sharp.length], start = indices[i];
        const count = (indices[j] - start + line.length) % line.length || line.length;
        let deviation = 0;
        for(let m = 0; m < count; ++m)
            deviation = Math.max(deviation, segmentDistance2(line[(start + m) % line.length], corners[i], corners[j]));
        if((i + 1) % n == j || deviation < (isHard ? 1 : .16)){   // straight line between two corners
            segments.push([corners[j]]);
            return;
        }
        const offset = v => (v - start + line.length) % line.length;
        const inner = kept.filter(v => offset(v) > 1.5 && offset(v) < count - 1.5).sort((a, b) => offset(a) - offset(b));
        const points = [corners[i], ...inner.map(at), corners[j]];
        const w = Math.max(3, Math.min(window, count / 5));
        fitCurve(points, getTangent(points, 0, 2 * w), getTangent(points, points.length - 1, 2 * w), fitTolerance, w, segments);
    });
    return {start: corners[sharp[0]], segments: segments};
}

// Converts an outline to line segments. Curves next to the border can slightly leave the workpiece, thus the points are limited to it
function flattenOutline(outline, width, height){
    const points = [outline.start];
    for(const segment of outline.segments){
        const a = points[points.length - 1];
        if(segment.length == 1){
            points.push(segment[0]);
            continue;
        }
        const [b, c, d] = segment;
        const curvature = Math.max(Math.hypot(a.x - 2 * b.x + c.x, a.y - 2 * b.y + c.y), Math.hypot(b.x - 2 * c.x + d.x, b.y - 2 * c.y + d.y));
        const count = Math.max(1, Math.ceil(Math.sqrt(.75 * curvature / CURVE_TOLERANCE)));
        for(let i = 1; i <= count; ++i){
            const t = i / count, s = 1 - t;
            const f = [s * s * s, 3 * s * s * t, 3 * s * t * t, t * t * t];
            points.push(new Point2D(f[0] * a.x + f[1] * b.x + f[2] * c.x + f[3] * d.x, f[0] * a.y + f[1] * b.y + f[2] * c.y + f[3] * d.y));
        }
    }
    return cleanLine(points.map(p => new Point2D(Math.max(0, Math.min(width, p.x)), Math.max(0, Math.min(height, p.y)))));
}

// removes points which are on top of each other or in the middle of a straight line
function cleanLine(points){
    let line = points.filter((p, i) => distance2(p, points[(i + 1) % points.length]) > 1e-8);
    line = line.filter((p, i) => {
        const a = line[(i + line.length - 1) % line.length], b = line[(i + 1) % line.length];
        const ux = p.x - a.x, uy = p.y - a.y, vx = b.x - p.x, vy = b.y - p.y;
        return Math.abs(ux * vy - uy * vx) > 1e-6 * Math.hypot(ux, uy) * Math.hypot(vx, vy) || ux * vx + uy * vy < 0;
    });
    return line.length < 3 ? [] : line;
}

// Returns the grey values of the levels from 255 down to 0, evenly distributed. thresholds[i] is the border between the
// levels i and i + 1, values up to it are part of the lower level i + 1
function getUniformLevels(count){
    const levels = Array.from({length: count}, (_, i) => 255 * (1 - i / (count - 1)));
    return {levels: levels, thresholds: levels.slice(1).map((l, i) => (l + levels[i]) / 2)};
}

// Same borders, but each level is moved to the average of the grey values which belong to it. The first and the last one stay
// at 255 and 0, levels without any pixels stay where they are
function getAveragedLevels(grey, count){
    const {levels, thresholds} = getUniformLevels(count);
    const histogram = new Float64Array(256);
    for(const v of grey) ++histogram[v];
    const sums = levels.map(() => 0), counts = levels.map(() => 0);
    for(let v = 0; v < 256; ++v){
        const i = thresholds.filter(t => v <= t).length;
        sums[i] += v * histogram[v];
        counts[i] += histogram[v];
    }
    return {levels: levels.map((l, i) => i > 0 && i < count - 1 && counts[i] ? sums[i] / counts[i] : l), thresholds: thresholds};
}

// grey contains one byte per pixel. Returns the outlines of the area darker than threshold (0 - 1) scaled to the work size
function vectorize(grey, cols, rows, threshold, width, height){
    const w = cols + 2, h = rows + 2;
    const values = new Float32Array(w * h).fill(-1);
    for(let y = 0; y < h; ++y){
        for(let x = 0; x < w; ++x){
            const cx = Math.max(1, Math.min(cols, x)), cy = Math.max(1, Math.min(rows, y));
            const v = threshold - grey[(cy - 1) * cols + cx - 1] / 255;
            if(x == cx && y == cy) values[y * w + x] = v;
            else if(x == cx || y == cy) values[y * w + x] = v >= 0 ? -Math.max(v, 1e-4) : v;  // outline exactly at the image border
        }
    }
    const scale = p => new Point2D((p.x - .5) / cols * width, (p.y - .5) / rows * height);
    const outlines = [];
    for(const line of getIsoLines(values, w, h)){
        const outline = fitOutline(line);
        if(outline) outlines.push({start: scale(outline.start), segments: outline.segments.map(s => s.map(scale))});
    }
    return outlines;
}

// Stamps use the mirrored outlines of the engraving instead of the outlines of the mirrored image to fit exactly
function mirrorOutline(outline, width){
    const mirror = p => new Point2D(width - p.x, p.y);
    const segments = [];
    let end = outline.start;
    for(const segment of outline.segments){
        segments.unshift([...segment.slice(0, -1).reverse(), end].map(mirror));
        end = segment[segment.length - 1];
    }
    return {start: mirror(outline.start), segments: segments};
}

// all layers are painted on top of each other, the lowest one in black
function getSvgString(layers, levels, width, height){
    const point = p => p.x.toFixed(3) + ' ' + p.y.toFixed(3);
    let svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + 'mm" height="' + height + 'mm" viewBox="0 0 ' + width + ' ' + height + '">\n';
    svg += '<rect width="100%" height="100%" fill="white"/>\n';
    layers.forEach((outlines, i) => {
        const grey = Math.round(levels[i + 1]);
        const path = outlines.map(o => 'M' + point(o.start) + o.segments.map(s => (s.length == 1 ? 'L' : 'C') + s.map(point).join(' ')).join('') + 'Z');
        svg += '<path fill="rgb(' + grey + ',' + grey + ',' + grey + ')" fill-rule="evenodd" d="' + path.join('') + '"/>\n';
    });
    return svg + '</svg>\n';
}

// ----------------------------------------------------------------------------------------
// distance fields
// ----------------------------------------------------------------------------------------

// regular grid covering the workpiece
class Field{
    constructor(width, height, cellSize){
        this.width = width;
        this.height = height;
        this.cell = cellSize;
        this.cols = Math.ceil(width / cellSize) + 5;
        this.rows = Math.ceil(height / cellSize) + 5;
    }
    toGrid(v){ return v / this.cell + 2; }
    toWorld(v){ return (v - 2) * this.cell; }

    // Distance to the lines. For closed lines it is positive inside of the region
    // Distances above maxDistance can be too large, limiting it is faster
    async lineDistance(lines, closed, maxDistance){
        const {cols, rows} = this;
        if(!closed && !lines.length) return new Float32Array(cols * rows).fill(Infinity);
        const segments = [], seeds = new Float32Array(cols * rows).fill(-1), seedDist = new Float32Array(cols * rows).fill(Infinity);
        const crossings = Array.from({length: rows}, () => []);
        for(const line of lines){
            for(let i = 0; i < line.length - (closed ? 0 : 1); ++i){
                const p = line[i], q = line[(i + 1) % line.length];
                const a = new Point2D(this.toGrid(p.x), this.toGrid(p.y)), b = new Point2D(this.toGrid(q.x), this.toGrid(q.y));
                const steps = Math.ceil(2 * Math.sqrt(distance2(a, b))) + 1;
                for(let j = 0; j <= steps; ++j){
                    const cur = lerp(a, b, j / steps);
                    const c = new Point2D(Math.round(cur.x), Math.round(cur.y));
                    const cell = c.y * cols + c.x, d = segmentDistance2(c, a, b);
                    if(d < seedDist[cell]) seedDist[cell] = d, seeds[cell] = segments.length / 4;
                }
                segments.push(a.x, a.y, b.x, b.y);
                for(let y = Math.ceil(Math.min(a.y, b.y)); y < Math.max(a.y, b.y); ++y)
                    crossings[y].push(a.x + (y - a.y) / (b.y - a.y) * (b.x - a.x));
            }
        }
        const dist = await getDistances(seeds, cols, rows, segments, this.cell, maxDistance && maxDistance / this.cell);
        if(!closed) return dist;
        for(let y = 0; y < rows; ++y){
            const row = crossings[y].sort((a, b) => a - b), start = y * cols;
            row.push(Infinity);
            for(let x = 0, c = 0; x < cols;){       // negative outside, which is before each second crossing
                const end = Math.min(cols, Math.max(x, Math.ceil(row[c])));
                if(!(c & 1)) for(let i = start + x; i < start + end; ++i) dist[i] = -dist[i];
                x = end;
                ++c;
            }
        }
        return dist;
    }

    signedDistance(lines){ return this.lineDistance(lines, true); }

    // Distance to the closest of the grid points with the given indices. Distances above maxDistance can be too large
    async distanceTo(points, maxDistance){
        const {cols, rows, cell} = this, count = cols * rows, reach = Math.ceil(maxDistance / cell);
        if(points.length * (2 * reach + 1) ** 2 > 2e7){
            const seeds = new Float32Array(count).fill(-1);
            for(const i of points) seeds[i] = i;
            return getDistances(seeds, cols, rows, null, cell, reach);
        }
        // only few points, this is faster than using the graphics card
        const dist = new Float32Array(count).fill(Infinity);
        for(const i of points){
            const px = i % cols, py = (i - px) / cols;
            for(let y = Math.max(0, py - reach); y <= Math.min(rows - 1, py + reach); ++y){
                for(let x = Math.max(0, px - reach); x <= Math.min(cols - 1, px + reach); ++x){
                    const d = (x - px) * (x - px) + (y - py) * (y - py), j = y * cols + x;
                    if(d < dist[j]) dist[j] = d;
                }
            }
        }
        for(let i = 0; i < count; ++i) dist[i] = Math.sqrt(dist[i]) * cell;
        return dist;
    }

    // min(values - offset, limit) for all grid points, limit is optional
    shrink(values, offset, limit){
        const res = new Float32Array(values.length);
        if(limit) for(let i = 0; i < res.length; ++i) res[i] = Math.min(values[i] - offset, limit[i]);
        else for(let i = 0; i < res.length; ++i) res[i] = values[i] - offset;
        return res;
    }

    // limits the area with positive values to everything closer than reach to one of the points
    async limitToSurrounding(values, points, reach){
        const res = await this.distanceTo(points, reach + 2 * this.cell);
        for(let i = 0; i < res.length; ++i) res[i] = Math.min(values[i], reach - res[i]);
        return res;
    }

    // positive inside of the workpiece
    borderDistance(){
        const res = new Float32Array(this.cols * this.rows);
        for(let y = 0; y < this.rows; ++y)
            for(let x = 0; x < this.cols; ++x)
                res[y * this.cols + x] = Math.min(this.toWorld(x), this.toWorld(y), this.width - this.toWorld(x), this.height - this.toWorld(y));
        return res;
    }

    getOutlines(values){
        return getIsoLines(values, this.cols, this.rows)
            .map(line => cleanLine(simplify(line.map(p => new Point2D(this.toWorld(p.x), this.toWorld(p.y))), CURVE_TOLERANCE, true)))
            .filter(line => line.length);
    }

    // Closed tool paths around the area with positive values. In contrast to getOutlines areas without a width are kept,
    // they appear where the tool exactly fits
    getClosedPaths(values){
        return getIsoLines(values, this.cols, this.rows).map(line =>
            ({points: simplify(line.map(p => new Point2D(this.toWorld(p.x), this.toWorld(p.y))), PATH_TOLERANCE, true), closed: true}));
    }

    sample(values, x, y){
        const gx = Math.max(0, Math.min(this.cols - 1.001, this.toGrid(x))), gy = Math.max(0, Math.min(this.rows - 1.001, this.toGrid(y)));
        const i = Math.floor(gy) * this.cols + Math.floor(gx), tx = gx % 1, ty = gy % 1;
        return (1 - ty) * ((1 - tx) * values[i] + tx * values[i + 1]) + ty * ((1 - tx) * values[i + this.cols] + tx * values[i + this.cols + 1]);
    }

    // Fills the area with positive values with a zig zag path of horizontal lines
    // Neighbouring lines are connected by moving straight down to the next line if this stays in the area with positive
    // allowed values. There are no diagonal movements
    getZigZag(values, allowed, lineDistance){
        const ys = [];
        for(let y = lineDistance / 2; y < this.height; y += lineDistance) ys.push(y);
        return this.getZigZagLines(values, allowed, ys);
    }

    // Same, but the lines are positioned separately for each connected area to fit its height. With coverEnds the first and the
    // last line are exactly at the ends of the area, otherwise up to half of the line distance away from them
    getFittedZigZag(values, allowed, lineDistance, coverEnds){
        const {cols} = this, labels = new Int32Array(values.length), paths = [];
        for(let i = 0, label = 0; i < values.length; ++i){
            if(!(values[i] >= 0) || labels[i]) continue;
            const area = {labels, label: ++label, left: cols, right: 0}, stack = [i];
            let bottom = 0;
            labels[i] = label;
            while(stack.length){
                const j = stack.pop(), x = j % cols;
                area.left = Math.min(area.left, x);
                area.right = Math.max(area.right, x);
                bottom = Math.max(bottom, Math.floor(j / cols));
                for(const n of [j - 1, j + 1, j - cols, j + cols])
                    if(values[n] >= 0 && !labels[n]) labels[n] = label, stack.push(n);
            }
            const top = Math.floor(i / cols), height = (bottom - top) * this.cell;
            const count = Math.max(1, Math.ceil(height / lineDistance - 1e-6)), ys = [];
            if(coverEnds && height > 0) for(let l = 0; l <= count; ++l) ys.push(this.toWorld(top) + l * height / count);
            else for(let l = 0; l < count; ++l) ys.push(this.toWorld(top) + (l + .5) * height / count);
            paths.push(...this.getZigZagLines(values, allowed, ys, area));
        }
        return paths;
    }

    // creates the lines at the positions ys. If area is set only the parts of the lines in this connected area are used
    getZigZagLines(values, allowed, ys, area){
        const {cols} = this;
        const left = area ? area.left - 1 : 0, right = area ? area.right + 1 : cols - 1;
        let open = [];
        const paths = [];
        for(const y of ys){
            const gy = this.toGrid(y), row = Math.floor(gy) * cols, t = gy % 1;
            const at = x => (1 - t) * values[row + x] + t * values[row + cols + x];
            const isInArea = (start, end) => {
                if(!area) return true;
                for(let x = Math.floor(this.toGrid(start)); x <= Math.ceil(this.toGrid(end)); ++x)
                    if(area.labels[row + x] == area.label || area.labels[row + cols + x] == area.label) return true;
                return false;
            };
            const intervals = [];
            let start = this.toWorld(left);
            for(let x = left + 1, last = at(left); x <= right; ++x){
                const cur = at(x);
                if((last >= 0) != (cur >= 0)){
                    const pos = this.toWorld(x - 1 + last / (last - cur));
                    if(cur >= 0) start = pos;
                    else if(isInArea(start, pos)) intervals.push([new Point2D(start, y), new Point2D(pos, y)]);
                }
                last = cur;
            }
            const nextOpen = [];
            for(const interval of intervals){
                let best = null, bestDist = Infinity, bestX = 0;
                for(const path of open){
                    const end = path[path.length - 1], start = path[path.length - 2];
                    // position closest to the end of the last line which is part of both lines
                    const x = Math.max(interval[0].x, Math.min(interval[1].x, end.x));
                    if(x < Math.min(start.x, end.x) || x > Math.max(start.x, end.x)) continue;
                    const d = Math.abs(x - end.x);
                    if(d < bestDist && this.isFree(allowed, new Point2D(x, end.y), new Point2D(x, y))) best = path, bestDist = d, bestX = x;
                }
                if(best){
                    open.splice(open.indexOf(best), 1);
                    const end = best[best.length - 1];
                    if(bestX != end.x) best.push(new Point2D(bestX, end.y));
                    best.push(new Point2D(bestX, y));
                    // going to the closer end first to cover the whole line
                    const [near, far] = bestX - interval[0].x < interval[1].x - bestX ? interval : [interval[1], interval[0]];
                    if(near.x != bestX) best.push(near);
                    best.push(far);
                }
                else paths.push(best = [...interval]);
                nextOpen.push(best);
            }
            open = nextOpen;
        }
        return paths.map(path => ({points: path, closed: false}));
    }

    isFree(allowed, a, b){
        const steps = Math.ceil(Math.sqrt(distance2(a, b)) / this.cell);
        for(let i = 1; i < steps; ++i){
            const p = lerp(a, b, i / steps);
            if(this.sample(allowed, p.x, p.y) < -.1 * this.cell) return false;
        }
        return true;
    }
}

// ----------------------------------------------------------------------------------------
// v-carving
// ----------------------------------------------------------------------------------------

// Moves a v-bit along the lines such that the cut touches the line without crossing any other part of it.
// This is achieved by the largest circle inside of the region touching the line at each point. The circle gets smaller
// towards corners, thus the bit is retracted there. The radius is limited to maxRadius.
// Returns for each line an array of {x, y, radius, border}, border being the point at which the line is touched
async function getCarvePositions(lines, maxRadius, spacing, tolerance){
    const segments = [], samples = [], ends = [];
    for(const line of lines){
        const normals = line.map((p, i) => {
            const q = line[(i + 1) % line.length], l = Math.sqrt(distance2(p, q));
            return new Point2D(-(q.y - p.y) / l, (q.x - p.x) / l);
        });
        // turn[i] is the change of direction at the start of segment i, positive for corners pointing out of the region
        const turn = normals.map((n, i) => {
            const last = normals[(i + line.length - 1) % line.length];
            return Math.atan2(last.x * n.y - last.y * n.x, last.x * n.x + last.y * n.y);
        });
        const rotate = (n, a) => new Point2D(Math.cos(a) * n.x - Math.sin(a) * n.y, Math.sin(a) * n.x + Math.cos(a) * n.y);
        // Segments of a curve only have a single normal, thus the bit would jump back at the start of each segment. The normals
        // are interpolated next to small turns, but only as far as the line stays within the tolerance of a curve
        const getBlendLength = (a, l) => a > 0 && a < MAX_CURVE_TURN ? Math.min(l / 2, 8 * CURVE_TOLERANCE / a) : 0;
        line.forEach((p, i) => {
            const next = (i + 1) % line.length, q = line[next], n = normals[i];
            segments.push(p.x, p.y, q.x, q.y);
            // moving around corners pointing into the region
            const angle = turn[i];
            if(angle < 0){
                const last = normals[(i + line.length - 1) % line.length];
                const steps = Math.ceil(-angle / Math.sqrt(8 * CURVE_TOLERANCE / maxRadius));
                for(let j = 1; j < steps; ++j){
                    const m = rotate(last, angle * j / steps);
                    samples.push(p.x, p.y, m.x, m.y);
                }
            }
            const length = Math.sqrt(distance2(p, q));
            const blendStart = getBlendLength(angle, length), blendEnd = getBlendLength(turn[next], length);
            const steps = Math.ceil(length / spacing);
            const positions = [blendStart, length - blendEnd];
            for(let j = 0; j <= steps; ++j) positions.push(length * j / steps);
            positions.sort((a, b) => a - b);
            positions.forEach((pos, j) => {
                if(j > 0 && pos - positions[j - 1] < 1e-6) return;
                let a = 0;
                if(pos < blendStart) a = -angle / 2 * (1 - pos / blendStart);
                else if(length - pos < blendEnd) a = turn[next] / 2 * (1 - (length - pos) / blendEnd);
                const cur = lerp(p, q, pos / length), m = rotate(n, a);
                samples.push(cur.x, cur.y, m.x, m.y);
            });
        });
        ends.push(samples.length / 4);
    }
    const radii = await getInscribedRadii(samples, segments, maxRadius, tolerance);
    let i = 0;
    return ends.map(end => {
        const res = [];
        for(; i < end; ++i){
            const border = new Point2D(samples[4 * i], samples[4 * i + 1]);
            res.push({x: border.x + radii[i] * samples[4 * i + 2], y: border.y + radii[i] * samples[4 * i + 3], radius: radii[i], border: border});
        }
        return res;
    });
}

// Removes short detours of the carve path which return to almost the same position. This is only done if the circles of the
// detour do not reach further than tolerance out of the circles which remain, thus the bit still moves into real corners
function removeDetours(line, tolerance){
    const MAX_GAP = .1, MAX_DETOUR = 4, MAX_POINTS = 150;
    const n = line.length;
    const dist = (a, b) => Math.sqrt(distance2(a, b));
    const isCovered = (p, a, b) => {
        const l = distance2(a, b);
        const t = l > 0 ? Math.max(0, Math.min(1, ((p.x - a.x) * (b.x - a.x) + (p.y - a.y) * (b.y - a.y)) / l)) : 0;
        return [0, t, 1].some(t => dist(p, lerp(a, b, t)) + p.radius <= (1 - t) * a.radius + t * b.radius + tolerance);
    };
    const res = [];
    for(let i = 0; i < n;){
        res.push(line[i]);
        let next = i + 1, length = 0;
        for(let j = i + 1; j < n && j <= i + MAX_POINTS; ++j){
            length += dist(line[j - 1], line[j]);
            if(length > MAX_DETOUR) break;
            const gap = dist(line[i], line[j]);
            if(j == i + 1 || gap > MAX_GAP || length < 1.5 * gap + 1e-3) continue;
            let covered = true;
            for(let k = i + 1; covered && k < j; ++k) covered = isCovered(line[k], line[i], line[j]);
            if(covered) next = j;
        }
        i = next;
    }
    return res;
}

// ----------------------------------------------------------------------------------------
// mesh
// ----------------------------------------------------------------------------------------

// collects the triangles (x, height, y) of the multi level mesh
class LevelMesh{
    constructor(){
        this.vertices = [];
    }
    addQuad(a, b, c, d){
        for(const p of [a, b, c, a, c, d]) this.vertices.push(p.x, p.z, p.y);
    }
    // from and to are arrays of 3d points of the same length
    addWall(from, to){
        for(let i = 0; i < from.length; ++i){
            const j = (i + 1) % from.length;
            this.addQuad(from[i], from[j], to[j], to[i]);
        }
    }
    // horizontal area with the lines being its borders (even odd rule)
    addArea(lines, z){
        const edges = [];
        for(const line of lines){
            line.forEach((p, i) => {
                const q = line[(i + 1) % line.length];
                if(p.y != q.y) edges.push(p.y < q.y ? {a: p, b: q} : {a: q, b: p});
            });
        }
        edges.sort((e, f) => e.a.y - f.a.y);
        const ys = [...new Set(edges.flatMap(e => [e.a.y, e.b.y]))].sort((a, b) => a - b);
        const xAt = (e, y) => e.a.x + (y - e.a.y) / (e.b.y - e.a.y) * (e.b.x - e.a.x);
        const finish = (left, right, start, end) => this.addQuad(new Point3D(xAt(left, start), start, z), new Point3D(xAt(right, start), start, z),
            new Point3D(xAt(right, end), end, z), new Point3D(xAt(left, end), end, z));
        let active = [], nextEdge = 0, open = new Map();    // left edge -> {right, start} of all currently open trapezoids
        for(let i = 0; i < ys.length; ++i){
            const y = ys[i], mid = i + 1 < ys.length ? (y + ys[i + 1]) / 2 : y;
            active = active.filter(e => e.b.y > y);
            while(nextEdge < edges.length && edges[nextEdge].a.y <= y) active.push(edges[nextEdge++]);
            for(const e of active) e.x = xAt(e, mid);
            active.sort((e, f) => e.x - f.x);
            const nextOpen = new Map();
            for(let j = 0; j + 1 < active.length; j += 2){
                const trapezoid = open.get(active[j]);
                if(trapezoid && trapezoid.right == active[j + 1]){
                    nextOpen.set(active[j], trapezoid);
                    open.delete(active[j]);
                }
                else nextOpen.set(active[j], {right: active[j + 1], start: y});
            }
            for(const [left, {right, start}] of open) finish(left, right, start, y);
            open = nextOpen;
        }
    }
}

// ----------------------------------------------------------------------------------------
// tool paths
// ----------------------------------------------------------------------------------------

// Collects the movements of all tools in the order in which they have to be executed
class ToolPaths{
    constructor(stepdown){
        this.stepdown = Math.abs(stepdown) || Infinity;
        this.sections = [];     // {tool, points}, a new section is started for each tool change
    }
    // paths: array of {points, closed}. If the points have a z value it limits the depth
    // The material is removed in multiple steps from startDepth to endDepth (both negative)
    add(tool, paths, startDepth, endDepth){
        paths = paths.filter(p => p.points.length > 0);
        if(!paths.length) return;
        let section = this.sections[this.sections.length - 1];
        if(!section || section.tool !== tool){
            section = {tool: tool, points: []};
            this.sections.push(section);
        }
        const depths = [];
        for(let z = startDepth - this.stepdown; z > endDepth + 1e-6; z -= this.stepdown) depths.push(z);
        depths.push(endDepth);

        const out = section.points;
        let pos = out.length ? out[out.length - 1] : new Point2D(0, 0);
        const remaining = new Set(paths);
        while(remaining.size){
            let next = null, bestDist = Infinity;
            for(const path of remaining){
                const d = distance2(pos, path.points[0]);
                if(d < bestDist) next = path, bestDist = d;
            }
            remaining.delete(next);
            let points = next.closed ? [...next.points, next.points[0]] : next.points;
            const lowest = points.reduce((z, p) => Math.min(z, p.z ?? -Infinity), Infinity);
            out.push(new Point3D(points[0].x, points[0].y, SAFE_HEIGHT));
            for(let i = 0; i < depths.length; ++i){
                if(i > 0 && lowest >= depths[i - 1]) break;     // already at the final depth everywhere
                for(const p of points) out.push(new Point3D(p.x, p.y, Math.max(p.z ?? -Infinity, depths[i])));
                if(!next.closed) points = [...points].reverse();
            }
            pos = out[out.length - 1];
            out.push(new Point3D(pos.x, pos.y, SAFE_HEIGHT));
        }
    }
}

const toClosedPaths = lines => lines.map(line => ({points: simplify(line, PATH_TOLERANCE, true), closed: true}));

// Creates the paths to remove all material from the area in which floor is positive (the flat area at the bottom of a layer).
// The contour tool, a v-bit, is only used where the clear tool does not fit.
async function addClearPaths(paths, field, floor, border, tools, contourLineDistance, startDepth, endDepth){
    const {contourTool, clearTool, clearLineDistance} = tools;
    if(!clearTool) return;  // clearing is disabled
    const clearRadius = clearTool.diameter / 2, tolerance = field.cell;
    // border limits the tool center to the workpiece, it is negative at the border of the field
    const centers = field.shrink(floor, clearRadius, border);
    paths.add(clearTool, field.getZigZag(centers, centers, clearLineDistance), startDepth, endDepth);
    const clearOutlines = field.getClosedPaths(centers);
    paths.add(clearTool, clearOutlines, startDepth, endDepth);

    const contourCenters = field.shrink(floor, 0, border), remaining = [];
    const clearDist = await field.lineDistance(clearOutlines.map(l => [...l.points, l.points[0]]), false, clearRadius + 2 * tolerance);
    for(let i = 0; i < centers.length; ++i)
        if(contourCenters[i] > tolerance && centers[i] < 0 && clearDist[i] > clearRadius + tolerance) remaining.push(i);
    const left = await field.limitToSurrounding(contourCenters, remaining, contourLineDistance / 2 + tolerance);
    paths.add(contourTool, field.getZigZag(left, contourCenters, contourLineDistance), startDepth, endDepth);
}

// Creates the paths for a layer of a pocket. The only pass along the border is the one of the contour tool at the end.
// The zig zag lines to clear the area stop 1/3 of the tool diameter before the border
async function addPocketPaths(paths, field, dist, border, tools, overlap, startDepth, endDepth){
    const {contourTool, clearTool, clearLineDistance} = tools;
    const clearRadius = clearTool.diameter / 2, contourRadius = contourTool.diameter / 2;
    const contours = field.getClosedPaths(field.shrink(dist, contourRadius));
    // The strip left at the border has to be removed by the contour tool in a single pass. The ends of the zig zag lines
    // are round, thus the strip gets wider between two lines
    const roundness = clearRadius - Math.sqrt(clearRadius ** 2 - clearLineDistance ** 2 / 4);
    const allowance = Math.max(0, Math.min(clearTool.diameter / 3, .9 * contourTool.diameter - roundness));
    const centers = field.shrink(dist, clearRadius + allowance, border);
    const lines = field.getFittedZigZag(centers, centers, clearLineDistance, true);
    paths.add(clearTool, lines, startDepth, endDepth);

    // Remove what is still left with additional lines of the contour tool. The contour pass removes everything up to
    // its diameter away from the border
    const cutDist = await field.lineDistance(lines.map(l => l.points), false, clearRadius + 2 * field.cell);
    let remaining = [];
    for(let i = 0; i < dist.length; ++i)
        if(dist[i] > contourTool.diameter && cutDist[i] > clearRadius) remaining.push(i);
    const extraLines = [], reach = contourRadius / 2;
    const contourCenters = remaining.length ? field.shrink(dist, contourRadius + contourTool.diameter / 3, border) : null;
    for(let i = 0; i < 3 && remaining.length; ++i){
        const left = await field.limitToSurrounding(contourCenters, remaining, reach);
        const newLines = field.getFittedZigZag(left, contourCenters, Math.min(2 * reach, contourTool.diameter * overlap), false);
        extraLines.push(...newLines);
        const newDist = await field.lineDistance(newLines.map(l => l.points), false, contourRadius + 2 * field.cell);
        remaining = remaining.filter(j => newDist[j] > contourRadius);
    }
    paths.add(contourTool, extraLines, startDepth, endDepth);
    paths.add(contourTool, contours, startDepth, endDepth);
}

// Creates all outlines, the mesh and the tool paths
// grey contains one byte per pixel. The results are mirrored for stamps
// Returns {sections, mesh, outlines, levels, thresholds}
async function createContourPaths(command, width, height, depth, grey, cols, rows, tools){
    const type = command.contourType.selected;
    const isPocket = type == "Pocket", isStamp = type == "Engrave Stamp";
    // clearing can only be disabled for the engrave types
    const useClearing = isPocket || command.clearing;
    const contourTool = tools.find(t => t.name == command.tool), clearTool = useClearing ? tools.find(t => t.name == command.clearTool) : null;
    if(!contourTool || (useClearing && !clearTool)) throw new Error("Tool not found");
    if(!(contourTool.diameter > 0 && (!useClearing || clearTool.diameter > 0))) throw new Error("The tool diameter has to be larger than 0.");
    if(useClearing && clearTool.type == "V-Bit") throw new Error("A V-Bit can not be used as clear tool.");
    if(isPocket && contourTool.type == "V-Bit") throw new Error("Pockets can not be created with a V-Bit, use the type Engrave instead.");
    if(!isPocket && contourTool.type != "V-Bit") throw new Error(type + " needs a V-Bit as tool.");
    depth = Math.abs(depth);
    if(!(width > 0 && height > 0 && depth > 0)) throw new Error("The engrave size and depth have to be larger than 0.");
    const levelCount = command.levelCount;
    if(!(Number.isInteger(levelCount) && levelCount >= 2 && levelCount <= 256)) throw new Error("The level count has to be between 2 and 256.");
    const {levels, thresholds} = isPocket ? getAveragedLevels(grey, levelCount) : getUniformLevels(levelCount);
    const layerCount = levels.length - 1;
    const step = depth / layerCount;    // only for the engrave types, the depth of a pocket level depends on its grey value
    if(useClearing && !(command.clearOverlap > 0 && command.clearOverlap <= 100)) throw new Error("The clear overlap has to be between 0 and 100 percent.");
    const clearLineDistance = useClearing ? clearTool.diameter * command.clearOverlap / 100 : 0;
    const space = isStamp ? command.space : 0;
    if(!(space >= 0 && space < step)) throw new Error("The space has to be at least 0 and smaller than the depth of a level (" + step.toFixed(2) + " mm).");
    let slope = 0;      // width of a v-cut to one side per mm depth
    if(!isPocket){
        if(!(contourTool.angle > 0 && contourTool.angle < 180)) throw new Error("The angle of a V-Bit has to be between 0 and 180 degrees.");
        slope = Math.tan(contourTool.angle / 360 * Math.PI);
        const maxDepth = contourTool.diameter / 2 / slope;
        if(step > maxDepth + 1e-6) throw new Error(contourTool.name + " can only cut " + maxDepth.toFixed(2) + " mm deep, but each level is " + step.toFixed(2)
            + " mm deep. Reduce the engrave depth, increase the level count or use a larger V-Bit.");
    }
    // lines of the v-bit on flat areas leave ridges with a height of .1 mm
    const contourLineDistance = Math.max(.1, .2 * slope);
    const toolSettings = {contourTool, clearTool, clearLineDistance};

    const cell = Math.max(Math.min(width / cols, height / rows, (clearTool || contourTool).diameter / 10, contourTool.diameter / 10, .1), Math.sqrt(width * height / MAX_FIELD_CELLS), width / 4000, height / 4000);
    const field = new Field(width, height, cell);
    const border = field.borderDistance();

    // outlines and distances of all layers
    const outlines = [], layers = [];
    for(let i = 0; i < layerCount; ++i){
        outlines.push(vectorize(grey, cols, rows, thresholds[i] / 255, width, height)
            .map(outline => isStamp ? mirrorOutline(outline, width) : outline));
        let lines = outlines[i].map(outline => flattenOutline(outline, width, height)).filter(line => line.length);
        let dist = await field.signedDistance(lines);
        let tolerance = 4 * CURVE_TOLERANCE;
        if(i > 0 && !isPocket){
            // the walls of the upper layers are not vertical, thus this layer has to keep distance to them
            const upper = layers[i - 1].dist;
            const limited = field.shrink(upper, step * slope, dist);
            if(limited.some((d, j) => d < dist[j] - cell / 10 && dist[j] > 0)){
                lines = field.getOutlines(limited);
                dist = await field.signedDistance(lines);
                tolerance = 12 * CURVE_TOLERANCE;
            }
        }
        // the space of stamps is left at the bottom of the lowest layer
        const top = -depth * (1 - levels[i] / 255), bottom = -depth * (1 - levels[i + 1] / 255) + (i == layerCount - 1 ? space : 0);
        const layerDepth = top - bottom;
        const layer = {lines, dist, top: top, bottom: bottom, wallWidth: layerDepth * slope};
        if(!isPocket) layer.carve = await getCarvePositions(lines, layer.wallWidth, Math.max(cell, .1), tolerance);
        layers.push(layer);
    }

    const mesh = createLevelMesh(layers, field, isPocket, isStamp);
    const paths = new ToolPaths(command.stepdown);
    if(isStamp){
        // The stamp is the upside down engraving, thus starting with the lowest layer. What is a wall in the engraving is also
        // a wall here, such that the tip of the bit has to follow the outlines
        const stampDepth = depth - space;
        let startDepth = 0;
        for(let i = layerCount - 1; i >= 0; --i){
            const endDepth = -stampDepth - layers[i].top;
            await addClearPaths(paths, field, layers[i].dist.map(d => -d), border, toolSettings, contourLineDistance, startDepth, endDepth);
            paths.add(contourTool, toClosedPaths(layers[i].lines), startDepth, endDepth);
            startDepth = endDepth;
        }
    }
    else{
        for(const layer of layers){
            if(isPocket){
                await addPocketPaths(paths, field, layer.dist, border, toolSettings, command.clearOverlap / 100, layer.top, layer.bottom);
                continue;
            }
            await addClearPaths(paths, field, field.shrink(layer.dist, layer.wallWidth), border, toolSettings, contourLineDistance, layer.top, layer.bottom);
            const contours = layer.carve.map(line => ({points: simplify(removeDetours(line, PATH_TOLERANCE).map(p => new Point3D(p.x, p.y, layer.top - p.radius / slope)), PATH_TOLERANCE, true), closed: true}));
            paths.add(contourTool, contours, layer.top, layer.bottom);
        }
    }
    if(!paths.sections.length) throw new Error("There is nothing to cut, either the image has only a single level or the tools are too large.");
    return {sections: paths.sections, mesh: mesh, outlines: outlines, levels: levels, thresholds: thresholds};
}

// flat areas for each level connected by walls
function createLevelMesh(layers, field, isPocket, isStamp){
    const mesh = new LevelMesh();
    const {width, height} = field;
    // stamps are the upside down engraving with the topmost point at 0
    const toZ = z => isStamp ? layers[layers.length - 1].bottom - z : z;
    let area = [[new Point2D(0, 0), new Point2D(width, 0), new Point2D(width, height), new Point2D(0, height)]];
    for(const layer of layers){
        mesh.addArea([...area, ...layer.lines], toZ(layer.top));
        if(isPocket){
            for(const line of layer.lines)
                mesh.addWall(line.map(p => new Point3D(p.x, p.y, layer.top)), line.map(p => new Point3D(p.x, p.y, layer.bottom)));
            area = layer.lines;
        }
        else{
            const slope = layer.wallWidth / (layer.top - layer.bottom);
            for(const line of layer.carve)
                mesh.addWall(line.map(p => new Point3D(p.border.x, p.border.y, toZ(layer.top))), line.map(p => new Point3D(p.x, p.y, toZ(layer.top - p.radius / slope))));
            area = field.getOutlines(field.shrink(layer.dist, layer.wallWidth));
        }
    }
    mesh.addArea(area, toZ(layers[layers.length - 1].bottom));
    return new Float32Array(mesh.vertices);
}
