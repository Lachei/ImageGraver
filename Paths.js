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

// sets the z value of all points to the depth the tool can reach at their position
// The depths are calculated on the graphics card, see getToolDepths in ImageOps.js
async function setToolDepths(workWidth, workHeight, workDepth, image, points, tool){
    let toolRadius = tool.diameter / 2;
    let slope = 0;  // rise of the tool surface per mm distance to the tool center, 0 for endmills
    if(tool.type == "V-Bit"){
        if(!(tool.angle > 0 && tool.angle <= 180)) throw new Error("The angle of a V-Bit has to be between 0 and 180 degrees.");
        slope = 1 / Math.tan(tool.angle / 2 / 180 * Math.PI);   // the tool angle is the full angle of the tip
    }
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

async function createContourPath(createPathCommand, workWidth, workHeight, workDepth, image, tools){
    //first of all applying the difference of gaussians to get contour paths depending on tool size
    let tool= tools.find(e => e.name == createPathCommand.tool);
    if(!tool) throw new Error("Tool not found");
    let toolWidth = tool.diameter;
    let pixelXDist = workWidth / image.cols;
    let pixelYDist = workHeight / image.rows;
    let pixelDist = (pixelXDist + pixelYDist) / 2; //using the average distance
    let coverage = Math.ceil(toolWidth / pixelDist * 2);
    if((coverage & 1) == 0) ++coverage;    //ensuring we do have an uneven number
    let mask = await getContourMask(image, coverage, 5, 15);
    let contours = traceContours(mask, image.cols, image.rows);
    //extracting contours
    let pixel2World = p => {p.x = (p.x - .5) / (image.cols - 1) * workWidth, p.y =  (p.y - .5) / (image.rows - 1) * workHeight;};
    contours.forEach(contour => contour.forEach(pixel2World));
    // getting the 3d depth for all contours at once
    let contourPoints = contours.map(contour => samplePath(workWidth, workHeight, image, contour));
    await setToolDepths(workWidth, workHeight, workDepth, image, contourPoints.flat(), tool);
    let lines3d = new Array();
    for(const curLines of contourPoints){
        if(curLines.length == 0) continue;
        //bridging from last contour
        if(lines3d.length > 0){ //add connection line above the workpiece
            let lastPoint = lines3d[lines3d.length - 1];
            lines3d.push(new Point3D(lastPoint.x, lastPoint.y, 3)); //the connection line is always at higth 3, maybe change
            lines3d.push(new Point3D(curLines[0].x, curLines[0].y, 3));
        }
        for(const point of curLines) lines3d.push(point);
    }
    return lines3d;
}

// Orders the pixels of an edge mask to lines by following the outer borders (Suzuki and Abe, 1985)
// Returns an array of contours, each being an array of pixel positions at which the direction changes
function traceContours(mask, cols, rows){
    // working on a copy with an empty border. 0: empty, 1: not visited, 2: visited, -2: visited, right side is empty
    const w = cols + 2;
    const labels = new Int8Array(w * (rows + 2));
    for(let y = 0; y < rows; ++y)
        labels.set(mask.subarray(y * cols, (y + 1) * cols), (y + 1) * w + 1);
    const dirX = [1, 1, 0, -1, -1, -1, 0, 1], dirY = [0, -1, -1, -1, 0, 1, 1, 1];   // counter clockwise
    const deltas = dirX.map((x, i) => x + dirY[i] * w);
    const contours = [];
    for(let y = 1; y <= rows; ++y){
        let lastBorder = 0; // label of the last border passed in this row, positive if inside of a contour
        for(let x = 1; x <= cols; ++x){
            const start = y * w + x;
            if(labels[start] == 1 && labels[start - 1] == 0 && lastBorder <= 0)
                contours.push(followBorder(start));
            if(labels[start] != 0 && labels[start] != 1) lastBorder = labels[start];
        }
    }
    return contours.reverse();

    function followBorder(start){
        const points = [];
        const addPoint = pos => points.push(new Point2D(pos % w - 1, Math.floor(pos / w) - 1));
        let dir = 4;
        do{
            dir = (dir + 7) & 7;
        } while(labels[start + deltas[dir]] == 0 && dir != 4);
        if(dir == 4){   // single pixel
            labels[start] = -2;
            addPoint(start);
            return points;
        }
        const last = start + deltas[dir];
        let cur = start, prevDir = dir ^ 4;
        while(true){
            const from = dir;
            let step = dir;
            do{
                ++step;
            } while(labels[cur + deltas[step & 7]] == 0);
            dir = step & 7;
            if(dir > 0 && dir - 1 < from) labels[cur] = -2;     // passed the empty pixel to the right
            else if(labels[cur] == 1) labels[cur] = 2;
            if(dir != prevDir){
                addPoint(cur);
                prevDir = dir;
            }
            const next = cur + deltas[dir];
            if(next == start && cur == last) break;
            cur = next;
            dir = (dir + 4) & 7;
        }
        return points;
    }
}
