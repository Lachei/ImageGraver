const SAFE_HEIGHT = 3;

class Point2D{
    constructor(x, y){
        this.x = x;
        this.y = y;
    }
}

class Point3D{
    constructor(x, y, z){
        this.x = x;
        this.y = y;
        this.z = z;
    }
}

function distance2(a, b){
    let x = a.x - b.x;
    let y = a.y - b.y;
    return x * x + y * y;
}

function lerp(a, b, t){
    return new Point2D((1- t) * a.x + t * b.x, (1 - t) * a.y + t * b.y);
}

// steps along the sliced lines according to the pixel density (approximately 1 pixel per step)
function samplePath(workWidth, workHeight, image, slicedLines){
    let pixelDist = (workWidth / image.cols + workHeight / image.rows) / 2; //using the average distance
    let points = new Array();
    for(let i = 0; i < slicedLines.length - 1; ++i){
        let l = Math.sqrt(distance2(slicedLines[i], slicedLines[i + 1]));
        let segments = Math.ceil(l / pixelDist);
        for(let j = 0; j < segments; ++j){
            let cur = lerp(slicedLines[i], slicedLines[i + 1], j / segments);
            points.push(new Point3D(cur.x, cur.y, 0));
        }
    }
    return points;
}

// rise of the tool surface per mm distance to the tool center, 0 for endmills
function getToolSlope(tool){
    if(tool.type != "V-Bit") return 0;
    if(!(tool.angle > 0 && tool.angle <= 180)) throw new Error("The angle of a V-Bit has to be between 0 and 180 degrees.");
    return 1 / Math.tan(tool.angle / 2 / 180 * Math.PI);   // the tool angle is the full angle of the tip
}

// sets the z value of all points to the depth the tool can reach at their position
// The depths are calculated on the graphics card, see getToolDepths in ImageOps.js
async function setToolDepths(workWidth, workHeight, workDepth, image, points, tool){
    let toolRadius = tool.diameter / 2;
    let slope = getToolSlope(tool);
    let pixelPositions = new Float64Array(points.length * 2);
    for(let i = 0; i < points.length; ++i){
        pixelPositions[2 * i] = points[i].x / workWidth * (image.cols - 1) + .5;
        pixelPositions[2 * i + 1] = points[i].y / workHeight * (image.rows - 1) + .5;
    }
    let pixelSize = [workWidth / Math.max(image.cols - 1, 1), workHeight / Math.max(image.rows - 1, 1)];
    let expansion = [Math.ceil(toolRadius / workWidth * image.cols), Math.ceil(toolRadius / workHeight * image.rows)];
    let depths = await getToolDepths(image, pixelPositions, pixelSize, toolRadius, expansion, slope, tool.type == "Ball", workDepth);
    for(let i = 0; i < points.length; ++i)
        points[i].z = depths[i];
}

// applies post processing to the path. Currently only step down is done
function postProcessPath(path, postProcessParameters){
    let depth = postProcessParameters.depth;
    if(depth > 0) depth *= -1;
    let stepDown = postProcessParameters.stepdown;
    if(stepDown < 0) stepDown *= -1;
    let finalPoints = [];
    let anythingInLayer = true;
    let iterations = 0;
    for(let curDepth = 0; anythingInLayer && curDepth > depth; curDepth -= stepDown){
        const botDepth = curDepth - stepDown;
        anythingInLayer = false;
        finalPoints.push(new Point3D(path[0].x, path[0].y, SAFE_HEIGHT));
        for(let i = 0; i < path.length; ++i){
            // quick access
            let lastPoint = (i == 0) ? finalPoints[0]: path[i - 1];
            let curPoint = path[i];

            // handle top step in and out (drive down to intersection point with top plane)
            if(curPoint.z < curDepth && lastPoint.z >= curDepth ||  // step in
                curPoint.z >= curDepth && lastPoint.z < curDepth){
                let z = curDepth;
                let t = (z - curPoint.z) / (lastPoint.z - curPoint.z);
                let curX = t * lastPoint.x + (1 - t) * curPoint.x;
                let curY = t * lastPoint.y + (1 - t) * curPoint.y;
                
                if(curPoint.z < curDepth && lastPoint.z >= curDepth)
                    finalPoints.push(new Point3D(curX, curY, SAFE_HEIGHT));
                finalPoints.push(new Point3D(curX, curY, curDepth));
                if(curPoint.z >= curDepth && lastPoint.z < curDepth)
                    finalPoints.push(new Point3D(curX, curY, SAFE_HEIGHT));

                anythingInLayer = true;
            }
            // handle bot step out and step in (add point at bot depth plane intersection)
            if(curPoint.z < botDepth && lastPoint.z >= botDepth || // step out
                curPoint.z >= botDepth && lastPoint.z < botDepth){ // step in
                let z = botDepth;
                let t = (z - curPoint.z) / (lastPoint.z - curPoint.z);
                let curX = t * lastPoint.x + (1 - t) * curPoint.x;
                let curY = t * lastPoint.y + (1 - t) * curPoint.y;
                finalPoints.push(new Point3D(curX, curY, botDepth));

                anythingInLayer = true;
            }

            // add the current point if lower than the curDepth, clamp to bot depth
            // points exactly at curDepth were already reached by the previous step down (except for the surface)
            if(curPoint.z < curDepth || (curDepth == 0 && curPoint.z == 0)){
                finalPoints.push(new Point3D(curPoint.x, curPoint.y, Math.max(curPoint.z, botDepth)));

                anythingInLayer = true;
            }
            // travel between two separate cuts
            if(curPoint.z > 0) finalPoints.push(new Point3D(curPoint.x, curPoint.y, SAFE_HEIGHT));
        }
        let endPoint = path[path.length - 1];
        finalPoints.push(new Point3D(endPoint.x, endPoint.y, SAFE_HEIGHT));
        ++iterations;
    }
    console.log("Job uses " + iterations + " step downs");
    return finalPoints;
}

// Removes all points which are not needed to describe the movement (points with z > 0 are travel points at the safe height):
// - only the first and last point of a travel are kept
// - lifting the tool and going down again at the same position is removed
// - points of a cut are removed as long as the tool never moves further than tolerance (in mm) away from the original path
function optimizePath(path, tolerance){
    const MAX_CUT_POINTS = 512;    // longer cuts are split to limit the calculation time
    tolerance = Math.max(tolerance || 0, 1e-4);
    const isTravel = p => p.z > 0;
    const runEnd = start => {
        let end = start + 1;
        while(end < path.length && isTravel(path[end]) == isTravel(path[start])) ++end;
        return end;
    };
    const res = [];
    let cut = [];
    const finishCut = () => {
        for(let i = 0; i < cut.length; i += MAX_CUT_POINTS - 1){    // neighbouring parts share a point
            const points = simplify(cut.slice(i, i + MAX_CUT_POINTS), tolerance, false);
            for(let j = i > 0 ? 1 : 0; j < points.length; ++j) res.push(points[j]);
        }
        cut = [];
    };
    for(let start = 0, end; start < path.length; start = end){
        end = runEnd(start);
        if(!isTravel(path[start])){
            for(let i = start; i < end; ++i) cut.push(path[i]);
            continue;
        }
        const first = path[start], last = path[end - 1];
        const isMoving = distance2(first, last) > 1e-12;
        const isInside = start > 0 && end < path.length;
        const isVertical = isInside && distance2(path[start - 1], first) < 1e-12 && distance2(last, path[end]) < 1e-12;
        if(isVertical && !isMoving) continue;
        finishCut();
        if(start > 0 || end == path.length) res.push(first);
        if(end < path.length && (isMoving || start == 0)) res.push(last);
    }
    finishCut();
    return res;
}

// Returns the bounds which are set for a gcode command, centered on the workpiece, or null if the output is not limited
function getOutputBounds(command, workWidth, workHeight){
    const shape = command.outputBounds.selected;
    if(shape == "None") return null;
    const isCircle = shape == "Circle";
    const width = isCircle ? command.boundsDiameter : command.boundsWidth, height = isCircle ? command.boundsDiameter : command.boundsHeight;
    if(!(width > 0 && height > 0)) throw new Error("The size of the output bounds has to be larger than 0.");
    return {isCircle: isCircle, x: workWidth / 2, y: workHeight / 2, halfWidth: width / 2, halfHeight: height / 2};
}

// Removes all cuts for which the tool center is outside of the bounds. Cuts crossing the border end exactly there, the tool is
// then lifted and moved at the safe height to the position at which the path enters the bounds again
function clipPath(path, bounds){
    const {isCircle, x, y, halfWidth, halfHeight} = bounds;
    const EPSILON = 1e-6;
    const isInside = p => isCircle ? Math.hypot(p.x - x, p.y - y) <= halfWidth + EPSILON
        : Math.abs(p.x - x) <= halfWidth + EPSILON && Math.abs(p.y - y) <= halfHeight + EPSILON;
    // part of the line from a to b (0 - 1) which is inside, null if there is none
    const getInside = (a, b) => {
        const startsInside = isInside(a), endsInside = isInside(b);
        if(startsInside && endsInside) return [0, 1];
        const dx = b.x - a.x, dy = b.y - a.y, px = a.x - x, py = a.y - y;
        let start = 0, end = 1;
        if(isCircle){
            const l = dx * dx + dy * dy, m = (px * dx + py * dy) / l, root = m * m - (px * px + py * py - halfWidth * halfWidth) / l;
            if(!(root > 0)) return null;
            start = Math.max(start, -m - Math.sqrt(root));
            end = Math.min(end, -m + Math.sqrt(root));
        }
        else for(const [p, d, half] of [[px, dx, halfWidth], [py, dy, halfHeight]]){
            if(d == 0){
                if(Math.abs(p) > half + EPSILON) return null;
                continue;
            }
            start = Math.max(start, (-Math.sign(d) * half - p) / d);
            end = Math.min(end, (Math.sign(d) * half - p) / d);
        }
        if(startsInside) start = 0;
        if(endsInside) end = 1;
        return end > start ? [start, end] : null;
    };
    const at = (a, b, t) => t == 0 ? a : t == 1 ? b : new Point3D(a.x + t * (b.x - a.x), a.y + t * (b.y - a.y), a.z + t * (b.z - a.z));

    const res = [];
    let isCutting = false;      // true if the last point of res is the current position
    const lift = () => {
        if(isCutting) res.push(new Point3D(res[res.length - 1].x, res[res.length - 1].y, SAFE_HEIGHT));
        isCutting = false;
    };
    const plunge = p => {
        lift();
        res.push(new Point3D(p.x, p.y, SAFE_HEIGHT), p);
        isCutting = true;
    };
    path.forEach((b, i) => {
        if(b.z > 0) return lift();
        const a = path[i - 1];
        if(!a || a.z > 0){
            if(isInside(b)) plunge(b);
            return;
        }
        const inside = getInside(a, b);
        if(!inside) return lift();
        if(!isCutting || inside[0] > 0) plunge(at(a, b, inside[0]));
        res.push(at(a, b, inside[1]));
        if(inside[1] < 1) lift();
    });
    lift();
    return res;
}

// final steps for all generated paths
function finishPath(path, tolerance, bounds){
    path = optimizePath(path, tolerance);
    return bounds ? clipPath(path, bounds) : path;
}

//returns an array of 3d points which are the 3d points which describe the 3d movement of the cnc
async function createLinearPaths(createLinearPathCommand, workWidth, workHeight, workDepth, image, tools){   
    // the paths are always created in a box and start from front to back(y = 0 -> y = workHeight)
    let startPoint = new Point2D(0, 0);
    let angle = Math.abs(createLinearPathCommand.angle);
    if(angle % 180 < 90)
        startPoint.y = workHeight;
    angle *= Math.PI / 180; //convet to radians
    let tool= tools.find(e => e.name == createLinearPathCommand.tool);
    if(!tool) throw new Error("Tool not found");
    let toolWidth = tool.diameter;
    let lineWidth = toolWidth * createLinearPathCommand.overlap / 100;  // Overlap is given in percent

    let dir = new Point2D(Math.sin(angle), Math.cos(angle));
    let nor = new Point2D(dir.y, -dir.x);
    if(nor.x < 0 || (startPoint.y == 0 && nor.y < 0)){
        nor.x *= -1;
        nor.y *= -1;
    }
    
    startPoint.x += nor.x * (lineWidth / 2);
    startPoint.y += nor.y * (lineWidth / 2);

    let intersectBox = (p, d, w, h) => {
        let checkIntersection = (int) => {return !isNaN(int.x) && isFinite(int.x) &&
            !isNaN(int.y) && isFinite(int.y) &&
            int.x >= -.1 && int.x <= workWidth + .1 &&
            int.y >= -.1 && int.y <= workHeight + 1;};
        let inters = new Array();
        let lambda = -p.x / d.x;
        let int = new Point2D(p.x + lambda * d.x, p.y + lambda * d.y);
        if(checkIntersection(int))
            inters.push(int);
        lambda = (h - p.y) / d.y;
        int = new Point2D(p.x + lambda * d.x, p.y + lambda * d.y);
        if(checkIntersection(int))
            inters.push(int);
        lambda = (w - p.x) / d.x;
        int = new Point2D(p.x + lambda * d.x, p.y + lambda * d.y);
        if(checkIntersection(int))
            inters.push(int);
        lambda = -p.y / d.y;
        int = new Point2D(p.x + lambda * d.x, p.y + lambda * d.y);
        if(checkIntersection(int))
            inters.push(int);
        return inters;
    };

    let intersected = true;
    let begin = true;
    let c = 0;
    let slicedLines = new Array();
    while(begin || intersected){
        let intersections = intersectBox(startPoint, dir, workWidth, workHeight);
        intersected = intersections.length > 0;
        begin &= !intersected;

        // sorting the points to get a continous line
        if(c & 1)
            intersections.sort((a, b) => (a.x - b.x) * workHeight + (a.y - b.y));
        else
            intersections.sort((a, b) => (b.x - a.x) * workHeight + (b.y - a.y));

        slicedLines.push(...intersections);
        startPoint.x += nor.x * lineWidth;
        startPoint.y += nor.y * lineWidth;
        ++c;
    }
    let postProcessParameters = {depth : workDepth, stepdown: createLinearPathCommand.stepdown};
    let points = samplePath(workWidth, workHeight, image, slicedLines);
    await setToolDepths(workWidth, workHeight, workDepth, image, points, tool);
    return postProcessPath(points, postProcessParameters);
}

//returns an array of 3d points which are the 3d points which describe the 3d movement of the cnc
async function createCircularPath(createPathCommand, workWidth, workHeight, workDepth, image, tools){ 
    let angle = createPathCommand.angle;
    angle *= Math.PI / 180; //convet to radians
    let tool= tools.find(e => e.name == createPathCommand.tool);
    if(!tool) throw new Error("Tool not found");
    let toolWidth = tool.diameter;
    let lineWidth = toolWidth * createPathCommand.overlap / 100;  // Overlap is given in percent
    let midPoint = new Point2D(workWidth / 2, workHeight / 2);
    let isInside = p => p.x >= -.1 && p.y >= -.1 && p.x < workWidth + .1 && p.y < workHeight + .1;
    //transforms the 0 centered point to align with the rotated centroid
    let transform = p => new Point2D(Math.cos(angle) * p.x - Math.sin(angle) * p.y, Math.sin(angle) * p.x + Math.cos(angle) * p.y);
    let lerp = (a, b, t) => (1 - t) * a + t * b;

    let done = false;
    let slicedLines = new Array();
    let curRadius = lineWidth / 2;
    let curveResolution = createPathCommand.curveResolution;
    let ellipsis = Math.max(Math.min(1 - createPathCommand.ellipsis, 1), .1);
    while(!done){   //doing a single loop
        for(let i = 0; i < curveResolution; ++i){
            let r = lerp(curRadius, curRadius + lineWidth, i / curveResolution);    //geting the current radius
            let curAngle = i / curveResolution * 2 * Math.PI;
            //let rE = r * lerp(1, ellipsis, Math.abs(Math.sin(curAngle)));  //adding the ellipsis
            //let lerpFac = (i % (curveResolution / 2)) / (curveResolution / 4);
            //if(lerpFac > 1) lerpFac = 2 - lerpFac;
            //lerpFac = Math.sqrt(lerpFac);
            //let rE = lerp(1, ellipsis, lerpFac) * r;  //adding the ellipsis
            let p = new Point2D(Math.sin(curAngle) * r * ellipsis, Math.cos(curAngle) * r);
            p = transform(p);       //accounting for rotated ellipsis
            p.x += midPoint.x;      //transforming curve to be centered around the midpoint
            p.y += midPoint.y; 
            //check if still inside
            if(isInside(p)){
                slicedLines.push(p);
            }
            else{
                //projecting point onto the border
                if(p.x < 0) p.x = 0;
                if(p.x > workWidth) p.x = workWidth;
                if(p.y < 0) p.y = 0;
                if(p.y > workHeight) p.y = workHeight;
                slicedLines.push(p);
                done = true;    //stopping line generation
                break;          //stopping current loop
            }
        }
        curRadius += lineWidth; //increasing the lineWidth for the next loop
    }
    let postProcessParameters = {depth : workDepth, stepdown: createPathCommand.stepdown};
    let points = samplePath(workWidth, workHeight, image, slicedLines);
    await setToolDepths(workWidth, workHeight, workDepth, image, points, tool);
    return postProcessPath(points, postProcessParameters);
}

function getLineLength(line){
    return line.reduce((sum, p, i) => i ? sum + Math.sqrt(distance2(line[i - 1], p)) : 0, 0);
}

// Positions which are already part of a path, each one covers the area in the given radius (up to size)
class PointGrid{
    constructor(size){
        this.size = size;
        this.cells = new Map();
    }
    getKey(col, row){
        return row * 1e6 + col;
    }
    add(p, radius){
        const key = this.getKey(Math.floor(p.x / this.size), Math.floor(p.y / this.size));
        if(!this.cells.has(key)) this.cells.set(key, []);
        this.cells.get(key).push({x: p.x, y: p.y, radius2: radius * radius});
    }
    isCovered(p){
        const col = Math.floor(p.x / this.size), row = Math.floor(p.y / this.size);
        for(let y = row - 1; y <= row + 1; ++y)
            for(let x = col - 1; x <= col + 1; ++x)
                for(const other of this.cells.get(this.getKey(x, y)) || [])
                    if(distance2(p, other) < other.radius2) return true;
        return false;
    }
    // splits a line into the parts which are not covered
    getFreeParts(line){
        const parts = [];
        let part = null;
        for(const p of line){
            if(this.isCovered(p)) part = null;
            else if(part) part.push(p);
            else parts.push(part = [p]);
        }
        return parts.filter(part => part.length > 1);
    }
}

// Follows the bottom of all valleys which are rated with at least createPathCommand.valley: curvature * (1 - slope), see VALLEY_FS
async function createContourPath(createPathCommand, workWidth, workHeight, workDepth, image, tools){
    const tool = tools.find(e => e.name == createPathCommand.tool);
    if(!tool) throw new Error("Tool not found");
    const minRating = createPathCommand.valley;
    if(!(minRating > 0)) throw new Error("The valley setting has to be larger than 0.");
    // size of the valleys. The lines do not depend on the tool, it only defines how deep they can be cut
    const radius = Math.max(workWidth, workHeight) / 100;

    // Valleys with this size are always searched. The sensitivity adds searches for smaller and smaller ones, down to
    // the size of the pixels or 1/16 of the radius. Each search starts with the most distinct valleys, thus more sensitivity
    // only adds paths. Above 1 the smallest size is searched again for fainter and fainter valleys, above
    // 1.5 also the image without any smoothing
    const sensitivity = Math.min(1, createPathCommand.sensitivity), extra = Math.max(0, createPathCommand.sensitivity - 1);
    const pixel = workWidth / image.cols;
    const minDetail = Math.min(1, Math.max(1 / 16, 1.5 * pixel / radius));
    const count = Math.max(1, Math.ceil(-Math.log2(minDetail)));
    const searches = [];
    const addSearch = (detail, weight, minHeight = .5 * Math.sqrt(detail)) => searches.push({detail: detail, minRating: minRating / weight, minHeight: minHeight});
    addSearch(1, 1);
    for(let i = 1; i <= count; ++i){
        const weight = Math.min(1, sensitivity * count - i + 1);
        if(weight > 1e-6) addSearch(minDetail ** (i / count), weight);
    }
    if(extra > 0){
        const boost = 8 ** Math.min(1, 2 * extra);
        addSearch(minDetail, boost, .5 * Math.sqrt(minDetail) / boost);
    }
    if(extra > .5) addSearch(Math.min(minDetail, .75 * pixel / radius), 8, 8 * 64 ** (1 - 2 * extra));
    const lines = [], found = new PointGrid(Math.max(.3 * radius, pixel));
    let index = 0;
    for await(const valleys of getValleys(image, workWidth, workHeight, workDepth, radius, searches)){
        const search = searches[index++], detail = search.detail;
        const cell = workWidth / valleys.cols, size = Math.max(cell, radius * detail);
        // same relation between pixels and mm as in setToolDepths
        const toWorld = p => new Point2D(
            ((p.x + .5) * image.cols / valleys.cols - 1) / Math.max(image.cols - 1, 1) * workWidth,
            ((p.y + .5) * image.rows / valleys.rows - 1) / Math.max(image.rows - 1, 1) * workHeight);
        const newLines = [];
        for(const line of traceValleys(valleys, search.minRating, size / cell)){
            const points = line.map(toWorld);
            // only parts which were not found by the previous searches
            if(detail == 1) newLines.push(points);
            else newLines.push(...found.getFreeParts(points).filter(part => part.length == points.length || getLineLength(part) >= 2 * size));
        }
        // the smoothing moves the lines, by less for smaller valleys
        for(const line of newLines) for(const p of line) found.add(p, Math.max(.3 * size, detail <= minDetail ? pixel : 0));
        lines.push(...newLines.map(line => simplify(line, .1 * cell, false)));
    }
    if(!lines.length) throw new Error("No valleys found, try a smaller value for valley or a higher sensitivity.");

    // the tool stays down for short connections, this is safe as the depth is calculated for the whole path
    const parts = [];
    for(const line of orderLines(lines)){
        const last = parts[parts.length - 1];
        if(last && distance2(last[last.length - 1], line[0]) <= radius * radius) last.push(...line);
        else parts.push(line);
    }
    const cuts = parts.map(part => {
        const end = part[part.length - 1];
        return [...samplePath(workWidth, workHeight, image, part), new Point3D(end.x, end.y, 0)];
    });
    await setToolDepths(workWidth, workHeight, workDepth, image, cuts.flat(), tool);
    const path = cuts.flatMap(cut => {
        const start = cut[0], end = cut[cut.length - 1];
        return [new Point3D(start.x, start.y, SAFE_HEIGHT), ...cut, new Point3D(end.x, end.y, SAFE_HEIGHT)];
    });
    return postProcessPath(path, {depth: workDepth, stepdown: createPathCommand.stepdown});
}

// Sorts and turns the lines such that each one starts close to the end of the previous one
function orderLines(lines){
    // the ends of all remaining lines are stored in a grid with about one line per cell. Entries: 2 * line, + 1 for the end
    const getEnd = entry => entry & 1 ? lines[entry >> 1][lines[entry >> 1].length - 1] : lines[entry >> 1][0];
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for(let i = 0; i < 2 * lines.length; ++i){
        const p = getEnd(i);
        minX = Math.min(minX, p.x), maxX = Math.max(maxX, p.x);
        minY = Math.min(minY, p.y), maxY = Math.max(maxY, p.y);
    }
    const size = Math.max(Math.sqrt((maxX - minX) * (maxY - minY) / lines.length), Math.max(maxX - minX, maxY - minY) / 1000, 1e-6);
    const cols = Math.floor((maxX - minX) / size) + 1, rows = Math.floor((maxY - minY) / size) + 1;
    const toCol = x => Math.max(0, Math.min(cols - 1, Math.floor((x - minX) / size)));
    const toRow = y => Math.max(0, Math.min(rows - 1, Math.floor((y - minY) / size)));
    const cells = Array.from({length: cols * rows}, () => []);
    const getCell = p => cells[toRow(p.y) * cols + toCol(p.x)];
    for(let i = 0; i < 2 * lines.length; ++i) getCell(getEnd(i)).push(i);

    const res = [];
    let pos = new Point2D(minX, minY);
    while(res.length < lines.length){
        const col = toCol(pos.x), row = toRow(pos.y);
        let best = -1, bestDist = Infinity;
        const search = (x, y) => {
            if(x < 0 || y < 0 || x >= cols || y >= rows) return;
            for(const entry of cells[y * cols + x]){
                const d = distance2(pos, getEnd(entry));
                if(d < bestDist) best = entry, bestDist = d;
            }
        };
        // rings around the current cell, everything in the following rings is at least ring * size away
        for(let ring = 0; best < 0 || bestDist > ((ring - 1) * size) ** 2; ++ring){
            for(let x = col - ring; x <= col + ring; ++x){
                search(x, row - ring);
                if(ring) search(x, row + ring);
            }
            for(let y = row - ring + 1; y < row + ring; ++y){
                search(col - ring, y);
                search(col + ring, y);
            }
        }
        for(const entry of [best, best ^ 1]){
            const cell = getCell(getEnd(entry));
            cell.splice(cell.indexOf(entry), 1);
        }
        const line = best & 1 ? [...lines[best >> 1]].reverse() : lines[best >> 1];
        res.push(line);
        pos = line[line.length - 1];
    }
    return res;
}

// Connects the bottom positions of the valleys to lines, in pixel coordinates. data contains for each pixel the direction across
// the valley, the slope in this direction and the rating of the valley (see getValleys).
// Valleys have to reach minRating somewhere and are followed until the rating is less than half of it. Lines shorter than
// 2 * radius (in pixels) are removed, they are mostly noise
function traceValleys({cols, rows, data}, minRating, radius){
    const points = [], links = [];
    const addPoint = (x, y, rating) => {
        points.push({x: x, y: y, rating: rating});
        links.push([]);
        return points.length - 1;
    };
    const connect = (a, b) => {
        links[a].push(b);
        links[b].push(a);
    };
    // index of the bottom position between two neighbouring pixels, -1 if there is none
    const getCrossing = (x, y, dx, dy) => {
        const a = 4 * (y * cols + x), b = a + 4 * (dy * cols + dx);
        const cos = data[a] * data[b] + data[a + 1] * data[b + 1];     // 0 if one of both has no valley
        if(cos == 0) return -1;
        const slopeA = data[a + 2], slopeB = cos < 0 ? -data[b + 2] : data[b + 2];
        if((slopeA < 0) == (slopeB < 0)) return -1;
        const t = slopeA / (slopeA - slopeB);
        const rating = Math.max(data[a + 3], data[b + 3]);
        return rating < minRating / 2 ? -1 : addPoint(x + t * dx, y + t * dy, rating);
    };
    let above = new Int32Array(cols).fill(-1), below = new Int32Array(cols);    // crossings to the right of the pixels
    for(let x = 0; x < cols - 1; ++x) above[x] = getCrossing(x, 0, 1, 0);
    for(let y = 0; y < rows - 1; ++y){
        for(let x = 0; x < cols - 1; ++x) below[x] = getCrossing(x, y + 1, 1, 0);
        let left = getCrossing(0, y, 0, 1);
        for(let x = 0; x < cols - 1; ++x){
            const right = getCrossing(x + 1, y, 0, 1);
            const found = [above[x], right, below[x], left].filter(i => i >= 0);
            if(found.length == 2) connect(found[0], found[1]);
            else if(found.length > 2){  // several valleys meet
                const mean = key => found.reduce((sum, i) => sum + points[i][key], 0) / found.length;
                const center = addPoint(mean('x'), mean('y'), mean('rating'));
                found.forEach(i => connect(i, center));
            }
            left = right;
        }
        [above, below] = [below, above];
    }

    const lines = [];
    const isVisited = new Uint8Array(points.length);
    for(let start = 0; start < points.length; ++start){
        if(isVisited[start]) continue;
        const group = [start];
        isVisited[start] = 1;
        for(let i = 0; i < group.length; ++i)
            for(const next of links[group[i]])
                if(!isVisited[next]) isVisited[next] = 1, group.push(next);
        if(!group.some(i => points[i].rating >= minRating)) continue;

        // splitting the group at ends and junctions, closed lines are started anywhere
        const groupLines = [];
        const follow = (from, next) => {
            const line = [from, next];
            remove(from, next);
            while(links[next].length == 1 && !isNode[next]){
                const last = next;
                next = links[last][0];
                remove(last, next);
                line.push(next);
            }
            groupLines.push(line);
        };
        const remove = (a, b) => {
            links[a].splice(links[a].indexOf(b), 1);
            links[b].splice(links[b].indexOf(a), 1);
        };
        const degree = {}, isNode = {};
        for(const i of group) degree[i] = links[i].length, isNode[i] = degree[i] != 2;
        for(const i of group) while(isNode[i] && links[i].length) follow(i, links[i][0]);
        for(const i of group) if(links[i].length){
            isNode[i] = true;
            follow(i, links[i][0]);
        }
        let length = 0;
        const kept = [];
        for(const indices of groupLines){
            const line = indices.map(i => points[i]), l = getLineLength(line);
            const first = degree[indices[0]], last = degree[indices[indices.length - 1]];
            if(l < radius && Math.min(first, last) == 1 && Math.max(first, last) > 2) continue;   // short branch
            length += l;
            kept.push(line);
        }
        if(length >= 2 * radius) lines.push(...kept);
    }
    return lines;
}
