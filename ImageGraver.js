let imageLoaded = false;
let imageLoad = new Image();
let commandsQueue = [{ "type": "cmdInputImage", "id": 0, "error": "" , "_changed": true, "conversionType": new Selectable(["2Gray", "NN Depth"])}];
let activeCommand = 0;
let commandIdCount = 1;
let stepHints = { "kernelSize": "2", "space": "0.05", "tolerance": "0.01", "boundsWidth": "any", "boundsHeight": "any", "boundsDiameter": "any" };
// number settings shown as slider: [min, max, step]
let sliderRanges = { "valley": [.05, 3, .05], "sensitivity": [0, 2, .05] };
let gcodeCommands = ["cmdGcodeRelief", "cmdGcodePocket", "cmdGcodeEngrave"];
let reservedCommandFields = ["type", "error", "id", "imageCache", "imageSliced", "done", "processing"];

let inputFile = document.getElementById('fileInput');
let outputCanvas = document.getElementById('mainCanvas');
let canvas3d = document.getElementById('canvas3d');
let plotlyDiv = document.getElementById('plotlyDiv');
let imagePanel = document.getElementById('imagePanel');
let commandsQueuePanel = document.getElementById('commandsQueuePanel');
let commandsLoadPanel = document.getElementById('commandsLoadPanel');
let inspectorDiv = document.getElementById('inspectorDiv');
let button3d = document.getElementById('View3dButton');
let button2d = document.getElementById('View2dButton');
let engraveDepth = document.getElementById('depthValue');
let engraveWH = document.getElementById('whValue');
let whValue = document.getElementById('whValue');
let widthSelector = document.getElementById('widthSelector');   // if width selector is not active height is selected
let heightSelector = document.getElementById('heightSelector');
let feedRate = document.getElementById('graveSpeed');
let safeHeight = document.getElementById('safeHeight');
let vertStart = document.getElementById('vertStart');
let horStart = document.getElementById('horStart');
let selectedImageView = "2D";
let commandsExecuted = false;
initGl(canvas3d);
initImageOps();
canvas3d.addEventListener("webglcontextlost", (e) => {e.preventDefault();});
canvas3d.addEventListener("webglcontextrestored", (e) => {   //all gpu data is gone and has to be calculated again
    initGl(canvas3d);
    initImageOps();
    for(const command of commandsQueue){
        delete command.imageCache;
        delete command.imageSliced;
        delete command._pathBuffers;
        delete command._meshBuffers;
        command._changed = true;
    }
    executeCommands();
});
// Left mouse button or one finger: rotate, right mouse button or two fingers: move the camera center, pinch: zoom
let canvasPointers = new Map();     // last position of all pressed pointers
canvas3d.addEventListener("contextmenu", (e) => {e.preventDefault();});
canvas3d.addEventListener("pointerdown", (e) => {
    if(selectedImageView != "3D") return;
    canvas3d.setPointerCapture(e.pointerId);
    canvasPointers.set(e.pointerId, {x: e.clientX, y: e.clientY});
});
canvas3d.addEventListener("pointermove", (e) => {
    let last = canvasPointers.get(e.pointerId);
    if(!last) return;
    let cur = {x: e.clientX, y: e.clientY};
    canvasPointers.set(e.pointerId, cur);
    let delta = {x: 0, y: 0, z: 0};
    if(canvasPointers.size == 2){
        // each finger moves the middle between both by half of its movement
        delta.panX = (last.x - cur.x) / 2;
        delta.panY = (last.y - cur.y) / 2;
        let other = [...canvasPointers].find(p => p[0] != e.pointerId)[1];
        let lastDist = Math.hypot(last.x - other.x, last.y - other.y), curDist = Math.hypot(cur.x - other.x, cur.y - other.y);
        if(lastDist > 0 && curDist > 0) delta.z = (lastDist / curDist - 1) * 1e3;   // see drawScene for the zoom factor
    }
    else if(canvasPointers.size > 2) return;
    else if(e.buttons & 2){
        delta.panX = last.x - cur.x;
        delta.panY = last.y - cur.y;
    }
    else if(e.buttons & 1){
        delta.x = last.x - cur.x;
        delta.y = last.y - cur.y;
    }
    else return;
    let curCommand = commandsQueue.find(c => c.id == activeCommand);
    if(curCommand && curCommand.imageCache)
        draw3dView(curCommand, delta);
});
for(const type of ["pointerup", "pointercancel", "lostpointercapture"])
    canvas3d.addEventListener(type, (e) => {canvasPointers.delete(e.pointerId);});
canvas3d.addEventListener("wheel", (e) => {
    e.preventDefault();
    let curCommand = commandsQueue.find(c => c.id == activeCommand);
    if(curCommand && curCommand.imageCache)
        draw3dView(curCommand, {x: 0, y: 0, z: e.deltaY});
});
updateCommandView();
outputCanvas.addEventListener('dragover', (e) => {
    e.stopPropagation();
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
}, false);
outputCanvas.addEventListener('drop', (e) => {
    e.stopPropagation();
    e.preventDefault();
    //console.log(e.dataTransfer);
    imageLoad.src = URL.createObjectURL(e.dataTransfer.files[0]);
}, false);
inputFile.addEventListener('change', (e) => {
    imageLoad.src = URL.createObjectURL(e.target.files[0]);

}, false);

imageLoad.onload = () => {
    imageLoaded = true;
    commandsQueue[0]._changed = true;
    executeCommands();
};

engraveDepth.addEventListener("change", (e)=>{onEngraveSettingsChange();});
engraveWH.addEventListener("change", (e)=>{onEngraveSettingsChange();});
widthSelector.addEventListener("change", (e)=>{onEngraveSettingsChange();});
heightSelector.addEventListener("change", (e)=>{onEngraveSettingsChange();});

function onEngraveSettingsChange(){
    for(command of commandsQueue){
        if(gcodeCommands.includes(command.type))
            command._changed = true;
    }
    updateImageCanvas();
    executeCommands();
}

function inputNumberString(id, value, step) {
    let str = '<input type = "number" id= "' + id + '" name = "' + id + '" value = "' + value + '" step = "' + step + '">';
    str += '<label for="' + id + '">' + id + '</label><br>';
    return str;
}

function inputSliderString(id, value, [min, max, step]) {
    let str = '<input type = "range" id = "' + id + '" name = "' + id + '" min = "' + min + '" max = "' + max + '" step = "' + step + '" value = "' + value + '"';
    str += ' oninput = "this.nextElementSibling.firstElementChild.textContent = this.value">';
    str += '<label for="' + id + '">' + id + ': <span>' + value + '</span></label><br>';
    return str;
}

function inputTextString(id) {
    let str = '<input type = "number" id= "' + id + '" name = "' + id + '>';
    str += '<label for="' + id + '">' + id + '</label>';
    return str;
}

function inputBoolString(id, value) {
    let str = '<input type = "checkbox" id = "' + id + '" name = "' + id + '"' + (value ? ' checked' : '') + '>';
    str += '<label for="' + id + '">' + id + '</label><br>';
    return str;
}

function inputCombo(id, elements, selected){
    let str = '<select name = "' + id  +'" id = "' + id + '">';
    for(const e of elements){
        let selectedString = '';
        if(e == selected) selectedString = ' selected="selected" ';
        str += '<option value = "' + e + '"' + selectedString + '>' + e + '</option>';
    }
    str += '</select>';
    str += '<label for="'+ id + '">' + id + '</label><br>';
    return str;
}

// settings which have no effect for the current type
function isHiddenSetting(command, key) {
    if (key == "boundsWidth" || key == "boundsHeight") return command.outputBounds.selected != "Quad";
    if (key == "boundsDiameter") return command.outputBounds.selected != "Circle";
    if (key == "valley" || key == "sensitivity") return command.pathType.selected != "Contour";
    if (command.type != "cmdGcodeEngrave") return false;
    if (key == "space") return !command.stamp;
    if (key == "clearTool" || key == "clearOverlap") return !command.clearing;
    return false;
}

function updateInspector() {
    let curCommand = commandsQueue.find(c => c.id == activeCommand);
    inspectorDiv.innerHTML = ''; //reset inner html
    if (!curCommand) return;
    inspectorDiv.innerHTML += '<h4>' + curCommand.type + '</h4>';
    inspectorDiv.innerHTML += '<p>Error log: ' + curCommand.error + '</p>';
    if (curCommand.imageCache)
        inspectorDiv.innerHTML += '<p>Image out info: ' + String(curCommand.imageCache.rows) + '|' + String(curCommand.imageCache.cols) + '</p>'

    let keys = Object.keys(curCommand);
    keys = keys.filter((v, i, a) => { return !reservedCommandFields.includes(v); });    //all keys are editable except type error and id
    for (k of keys) {
        if(k[0] == '_') continue;
        if(isHiddenSetting(curCommand, k)) continue;
        switch (typeof curCommand[k]) {
            case "boolean":
                inspectorDiv.innerHTML += inputBoolString(k, curCommand[k]);
                break;
            case "number":
                if (sliderRanges[k]) {
                    inspectorDiv.innerHTML += inputSliderString(k, curCommand[k], sliderRanges[k]);
                    break;
                }
                let step = "1";
                if (stepHints[k]) step = stepHints[k];
                inspectorDiv.innerHTML += inputNumberString(k, String(curCommand[k]), step);
                break;
            case "string":
                if (k == "tool")
                    inspectorDiv.innerHTML += getToolSelector("Select tool", curCommand[k], k, curCommand.type == "cmdGcodeEngrave" ? "V-Bit" : null);
                if (k == "clearTool")
                    inspectorDiv.innerHTML += getToolSelector("Select clear tool", curCommand[k], k);
                break;
            case "object":
                if(curCommand[k].selectable){
                    inspectorDiv.innerHTML += inputCombo(k, curCommand[k].items, curCommand[k].selected);
                }
                break;
            default:
                console.log("Unmappable key type: " + (typeof curCommand[k]) + ". Can not edit");
        }
    }
    if(gcodeCommands.includes(curCommand.type)){    //adding the safe gcode button
        inspectorDiv.innerHTML += '<hr class = "dashed"><p>Downlaod:</p><input type = "text" id = "filename" value = "filename.gcode"><button tpye = "button" id = "downloadGcodeButton">Download GCode</button>';
        if(curCommand._points3d)
            inspectorDiv.innerHTML += '<p>Path points: ' + curCommand._points3d.length + ' (' + curCommand._pointCount + ' before optimization' + (curCommand.outputBounds.selected == "None" ? '' : ' and output bounds') + ')</p>';
        if(curCommand._toolSections && curCommand._toolSections.length > 1)
            inspectorDiv.innerHTML += '<p>One file per tool change, run them in this order:<br>' + curCommand._toolSections.map((s, i) => (i + 1) + '. ' + s.tool.name).join('<br>') + '</p>';
        if(curCommand._svg)
            inspectorDiv.innerHTML += '<br><button type = "button" id = "downloadSvgButton">Download SVG</button>';
        document.getElementById("downloadGcodeButton").addEventListener('click', (e) => {
            let c = commandsQueue.find(c => c.id == activeCommand);
            if(!c._points3d || !c._points3d.length) return;
            let {width, height} = getWorkSize(c.imageCache);
            let toGcode = points => getGcodeString(standardHeader, points, +feedRate.value, +safeHeight.value, width, height, vertStart.value, horStart.value);
            let filename = document.getElementById('filename').value;
            let sections = c._toolSections || [];
            if(sections.length < 2)
                downloadText(filename, toGcode(c._points3d));
            else{
                let base = filename.replace(/\.[^.]*$/, ''), extension = filename.substring(base.length);
                sections.forEach((s, i) => {
                    let name = base + '_' + String(i + 1).padStart(String(sections.length).length, '0') + '_' + s.tool.name + extension;
                    setTimeout(() => downloadText(name, toGcode(s.points)), i * 200);   //browsers drop downloads started at the same time
                });
            }
        });
        let svgButton = document.getElementById("downloadSvgButton");
        if(svgButton) svgButton.addEventListener('click', (e) => {
            let c = commandsQueue.find(c => c.id == activeCommand);
            if(c._svg) downloadText(document.getElementById('filename').value.replace(/\.[^.]*$/, '') + '.svg', c._svg);
        });
    }
    for (k of keys) {
        if(k[0] == '_') continue;
        let curElement = document.getElementById(k);
        if(typeof curCommand[k] == "object" && curCommand[k].selectable){
            curElement.addEventListener('change', (e) => {
                let comm = commandsQueue.findIndex(e => e.id == curCommand.id);
                commandsQueue[comm][e.target.id].selected = (curCommand[e.target.id].selected.constructor)(e.target.value);
                commandsQueue[comm]['_changed'] = true;
                executeCommands();
            });
        }
        else if(curElement){
            curElement.addEventListener('change', (e) => {
                let comm = commandsQueue.findIndex(e => e.id == curCommand.id);
                commandsQueue[comm][e.target.id] = e.target.type == 'checkbox' ? e.target.checked : (curCommand[e.target.id].constructor)(e.target.value);
                commandsQueue[comm]['_changed'] = true;
                executeCommands();
            });
        }   
    }
}

function downloadText(filename, text){
    let url = URL.createObjectURL(new Blob([text], {type: 'text/plain'}));
    let el = document.createElement('a');
    el.href = url;
    el.download = filename;
    el.style.display = 'none';
    document.body.appendChild(el);
    el.click();
    document.body.removeChild(el);
    setTimeout(() => URL.revokeObjectURL(url), 60000);
}

function deleteCommand(commandId) {
    if(commandsExecuted) return;
    let delIndex = commandsQueue.findIndex(e => e.id == commandId);
    clearResults(commandsQueue[delIndex]);
    commandsQueue = commandsQueue.filter((v, i, arr) => { return v.id != commandId; });
    deleteUnusedImages(commandsQueue.flatMap(c => [c.imageCache, c.imageSliced]));
    activeCommand = commandsQueue.length;
    if(delIndex == commandsQueue.length){   //last element was deleted
        updateImageCanvas();
        updateCommandView();
    }
    else{
        commandsQueue[delIndex]._changed = true;
        executeCommands();
    }
}

function draw3dView(command, mouseDelta){
    drawScene(command.imageCache, command._pathBuffers, command._meshBuffers, mouseDelta, {widthHeight: +engraveWH.value, widthSelected: widthSelector.checked, depth: +engraveDepth.value});
}

function updateImageCanvas() {
    let curCommand = commandsQueue.find(c => c.id == activeCommand);
    if (!curCommand) curCommand = commandsQueue[commandsQueue.length - 1];
    if (curCommand.imageCache) {
        if (selectedImageView == "3D") {
            outputCanvas.style.display = "none";
            plotlyDiv.style.display = "block";
            draw3dView(curCommand, {x: 0, y: 0, z: 0});
        }
        else if (selectedImageView == "2D") {
            plotlyDiv.style.display = "none";
            outputCanvas.style.display = "inline";
            showImage(outputCanvas, curCommand.imageSliced || curCommand.imageCache);
        }
        else {
            console.log('Unknown image view type: ' + selectedImageView);
        }
    }
}

// The neural net for the depth estimation (Depth Anything V2 Small, Apache 2.0) is only loaded when it is used for the first
// time. It runs on the graphics card with WebGPU if the browser supports it and on the processor otherwise
const DEPTH_LIBRARY = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.4.0';
const DEPTH_MODEL = 'onnx-community/depth-anything-v2-small';
const DEPTH_MODEL_REVISION = '4472b7362082ad9968fee890ca0f1e5aca36b93d';
const MAX_DEPTH_IMAGE_SIZE = 2048;  // the result does not contain more details for larger images
let depthEstimator = null;          // promise of a function calculating the depth
async function createDepthEstimator(useWebGpu){
    const {pipeline, RawImage} = await import(DEPTH_LIBRARY);
    let settings = {device: 'wasm', dtype: 'q8'}, inputSize = 518;
    if(useWebGpu){
        let adapter = null;
        if(navigator.gpu) adapter = await navigator.gpu.requestAdapter() || await navigator.gpu.requestAdapter();    // the first try can fail
        if(!adapter) throw new Error("WebGPU is not available.");
        settings = {device: 'webgpu', dtype: adapter.features.has('shader-f16') ? 'fp16' : 'fp32'};
        inputSize = 1036;   // finer details, too slow for the processor
    }
    const estimator = await pipeline('depth-estimation', DEPTH_MODEL, {revision: DEPTH_MODEL_REVISION, ...settings});
    return async (pixels, cols, rows) => {
        // same aspect ratio as the image, but always the same pixel count to limit the needed memory
        const stretch = Math.sqrt(cols / rows);
        estimator.processor.image_processor.size = {width: Math.round(inputSize * stretch), height: Math.round(inputSize / stretch)};
        return (await estimator(new RawImage(pixels, cols, rows, 4).rgb())).depth;
    };
}

async function estimateDepth(image){
    const scale = MAX_DEPTH_IMAGE_SIZE / Math.max(image.cols, image.rows);
    if(scale < 1) image = resizeImage(image, scale);
    const pixels = new Uint8ClampedArray(await readImage(image, false));
    const run = async useWebGpu => {
        if(!depthEstimator) depthEstimator = createDepthEstimator(useWebGpu);
        return (await depthEstimator)(pixels, image.cols, image.rows);
    };
    let depth;
    try{
        depth = await run(true).catch(e => {
            console.log("Calculating the depth on the processor: " + e.message);
            depthEstimator = null;
            return run(false);
        });
    }
    catch(e){
        depthEstimator = null;  //trying again the next time
        throw new Error("The depth could not be estimated, the first use needs an internet connection. " + e.message);
    }
    return greyImageFromBytes(depth.width, depth.height, new Uint8Array(depth.data));
}

function getWorkSize(image){
    let ratio = image.rows / image.cols;
    if(widthSelector.checked)
        return {width: +engraveWH.value, height: +engraveWH.value * ratio};
    return {width: +engraveWH.value / ratio, height: +engraveWH.value};
}

// calculates the results of a single command and stores them in the command. Returns the image for the next command
async function executeCommand(command, image){
    if(command.type == "cmdInputImage"){
        if(imageLoaded){    //all other commands work on grey images
            const input = imageFromHtmlImage(imageLoad);
            command.imageCache = command.conversionType.selected == "2Gray" ? convertToGrey(input) : await estimateDepth(input);
        }
        return command.imageCache;
    }
    if(!image) throw new Error("Previous command does not provide an image.");
    switch (command.type) {
        case "cmdResize":
            command.imageCache = resizeImage(image, command.scaleFactor);
            break;
        case "cmdSmoothImage":
            command.imageCache = gaussianBlur(image, command.kernelSize * 2 + 1);
            break;
        case "cmdNormalizeImage":
            command.imageCache = normalizeImage(image);
            break;
        case "cmdInvertImage":
            command.imageCache = invertImage(image);
            break;
        case "cmdColorTransformImage":
            command.imageCache = colorTransform(image, command.contrast, command.brightness, command.gammaCorrection);
            break;
        case "cmdHistEqualizationImage":
            command.imageCache = equalizeHistogram(image);
            break;
        case "cmdGcodeRelief":
            const {width, height} = getWorkSize(image);
            const createPath = {"Linear": createLinearPaths, "Circular": createCircularPath, "Contour": createContourPath}[command.pathType.selected];
            if(!createPath) throw new Error("Unkown path type " + command.pathType.selected);
            const bounds = getOutputBounds(command, width, height);
            console.time('Path creation');
            try{
                command._points3d = await createPath(command, width, height, +engraveDepth.value, image, tools);
            }
            finally{
                console.timeEnd('Path creation');
            }
            command._pointCount = command._points3d.length;
            command._points3d = finishPath(command._points3d, command.tolerance, bounds);
            if(!command._points3d.length) throw new Error(EMPTY_BOUNDS_ERROR);
            command._pathBuffers = getGlBuffersPath(command._points3d);
            command.imageCache = image;     //the image is shared with the previous command
            command.imageSliced = drawPathOnImage(image, command._pathBuffers, width, height);
            break;
        case "cmdGcodePocket":
        case "cmdGcodeEngrave":
            await createContourGcode(command, image);
            break;
        default:
            console.log("Unkown command: " + command.type);
            break;
    }
    return command.imageCache || image;
}

const EMPTY_BOUNDS_ERROR = "There is nothing to cut inside of the output bounds.";

async function createContourGcode(command, image){
    const isStamp = command.type == "cmdGcodeEngrave" && command.stamp;
    const {width, height} = getWorkSize(image);
    const bounds = getOutputBounds(command, width, height);
    const grey = await readGreyImage(image);
    const result = await createContourPaths(command, width, height, +engraveDepth.value, grey, image.cols, image.rows, tools);
    const reduced = reduceLevels(image, result.levels, result.thresholds, isStamp);
    command._pointCount = result.sections.reduce((n, s) => n + s.points.length, 0);
    for(const section of result.sections) section.points = finishPath(section.points, command.tolerance, bounds);
    const sections = result.sections.filter(s => s.points.length);
    if(!sections.length) throw new Error(EMPTY_BOUNDS_ERROR);
    command._toolSections = sections;
    command._points3d = sections.flatMap(s => s.points);
    command._svg = getSvgString(result.outlines, result.levels, width, height);
    command._meshBuffers = getGlBuffersMesh(result.mesh);
    command._pathBuffers = getGlBuffersPath(command._points3d);
    command.imageCache = reduced;
    command.imageSliced = drawPathOnImage(reduced, command._pathBuffers, width, height, true);
}

function clearResults(command){
    if(command._meshBuffers) gl.deleteBuffer(command._meshBuffers.position);
    delete command._meshBuffers;
    delete command._toolSections;
    delete command._svg;
    if(command._pathBuffers) gl.deleteBuffer(command._pathBuffers.position);
    delete command.imageCache;      //the images are deleted by deleteUnusedImages as they can be shared
    delete command.imageSliced;
    delete command._pathBuffers;
    delete command._points3d;
    delete command._pointCount;
}

// executes all commands starting from the first changed one
async function executeCommands(){
    if(commandsExecuted || !gpu) return;
    commandsExecuted = true;
    try{
        let start;  //settings can be changed during the calculation, thus repeating until nothing changed anymore
        while((start = commandsQueue.findIndex(c => c._changed)) >= 0){
            let image = null;
            for(let i = 0; i < start; ++i)
                image = commandsQueue[i].imageCache || image;
            for(let i = start; i < commandsQueue.length; ++i){
                commandsQueue[i].done = false;
                commandsQueue[i].processing = false;
                commandsQueue[i]._changed = true;
            }
            for(let i = start; i < commandsQueue.length; ++i){
                if(commandsQueue.findIndex(c => c._changed) < i) break; //an earlier command was changed
                let command = commandsQueue[i];
                command._changed = false;
                command.processing = true;
                updateCommandView();
                clearResults(command);
                try{
                    image = await executeCommand(command, image);
                    command.error = "";
                }
                catch(e){
                    console.log(e);
                    command.error = e.message;
                }
                command.done = true;
                command.processing = false;
                deleteUnusedImages(commandsQueue.flatMap(c => [c.imageCache, c.imageSliced]));
                updateCommandView();
                updateImageCanvas();
                if(!gl.isContextLost()) await gpuFinished();
            }
        }
    }
    catch(e){   //lost context, the commands are executed again when it is restored
        console.log(e);
    }
    finally{
        commandsExecuted = false;
    }
    updateInspector();
    if(gpu && !gl.isContextLost() && commandsQueue.some(c => c._changed)) executeCommands();
}

function getCommandDiv(command) {
    let additionalClasses = "";
    if (command.error && command.error.length)
        additionalClasses = " cmdError";
    if (command.id == activeCommand)
        additionalClasses += " cmdSelected"
    switch (command.type) {
        case "cmdInputImage":
            return '<div id = "cmdDiv' + String(command.id) + '" class = "cmdElement cmdInputImage ' + additionalClasses + '">Input Image</div>';
        case "cmdResize":
            return '<div id = "cmdDiv' + String(command.id) + '" class = "cmdElement ' + additionalClasses + '">Resize</div>';
        case "cmdSmoothImage":
            return '<div id = "cmdDiv' + String(command.id) + '" class = "cmdElement ' + additionalClasses + '">Smooth</div>';
        case "cmdNormalizeImage":
            return '<div id = "cmdDiv' + String(command.id) + '" class = "cmdElement ' + additionalClasses + '">Normalize</div>';
        case "cmdInvertImage":
            return '<div id = "cmdDiv' + String(command.id) + '" class = "cmdElement ' + additionalClasses + '">Invert</div>';
        case "cmdColorTransformImage":
            return '<div id = "cmdDiv' + String(command.id) + '" class = "cmdElement ' + additionalClasses + '">ColTrans</div>';
        case "cmdHistEqualizationImage":
            return '<div id = "cmdDiv' + String(command.id) + '" class = "cmdElement ' + additionalClasses + '">HistEqual</div>';
        case "cmdCreateLinearPath":
            return '<div id = "cmdDiv' + String(command.id) + '" class = "cmdElement ' + additionalClasses + '">LinPath</div>';
        case "cmdCreateCircularPath":
            return '<div id = "cmdDiv' + String(command.id) + '" class = "cmdElement ' + additionalClasses + '">CircPath</div>';
        case "cmdCreateContourPath":
            return '<div id = "cmdDiv' + String(command.id) + '" class = "cmdElement ' + additionalClasses + '">ContPath</div>';
        case "cmdGcodeRelief":
            return '<div id = "cmdDiv' + String(command.id) + '" class = "cmdElement ' + additionalClasses + '">Relief</div>';
        case "cmdGcodePocket":
            return '<div id = "cmdDiv' + String(command.id) + '" class = "cmdElement ' + additionalClasses + '">Pocket</div>';
        case "cmdGcodeEngrave":
            return '<div id = "cmdDiv' + String(command.id) + '" class = "cmdElement ' + additionalClasses + '">Engrave</div>';
        default:
            console.log("Unkown command: " + command);
            break;
    }
    return '';
}

function getLoadDiv(command){
    let additionalClasses = "";
    if(command.done)
        additionalClasses += " progressDone";
    else if(command.processing)
        additionalClasses += " progressProcessing";
    else
        additionalClasses += " progressAwait";
    return '<div id = "progressDiv' + String(command.id) + '" class = "progressElement ' + additionalClasses + '"></div>';
}

function updateCommandView() {
    commandsQueuePanel.innerHTML = '';
    commandsLoadPanel.innerHTML = '';
    for (const command of commandsQueue) {
        commandsQueuePanel.innerHTML += getCommandDiv(command);
        commandsLoadPanel.innerHTML += getLoadDiv(command);
    }
    for (const command of commandsQueue) {
        let curElem = document.getElementById('cmdDiv' + String(command.id));
        curElem.onclick = () => { activeCommand = command.id; updateImageCanvas(); updateCommandView(); updateInspector(); };
        curElem.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            if (command.id != 0) //the input image cannot be deleted
                deleteCommand(command.id);
        });
    }
    //console.log(commandsQueue);
}

// settings to limit the gcode to a shape in the center of the workpiece, starting with the size of the workpiece
function addBoundsSettings(command) {
    let image = commandsQueue[commandsQueue.length - 1].imageCache;
    let {width, height} = image ? getWorkSize(image) : {width: 100, height: 100};
    command.outputBounds = new Selectable(["None", "Quad", "Circle"]);
    command.boundsWidth = +width.toFixed(2);
    command.boundsHeight = +height.toFixed(2);
    command.boundsDiameter = +Math.min(width, height).toFixed(2);
}

function addCommand(type) {
    if(commandsExecuted) return;
    let obj = new Object();
    obj.type = type;
    obj.id = commandIdCount++;
    activeCommand = obj.id;
    obj.error = "";
    obj._changed = true;
    switch(type){
        case "cmdSmoothImage":
            obj.kernelSize = 4;
            break;
        case "cmdResize":
            obj.scaleFactor = .5;
            break;
        case "cmdColorTransformImage":
            obj.brightness = 0;
            obj.contrast = 1;
            obj.gammaCorrection = 1;
            break;
        case "cmdCreateLinearPath":
            obj.pathAngle = 0;
            obj.tool = tools[0].name;
            break;
        case "cmdGcodeRelief":
            obj.tool = "Ball_3mm";  //default tool is the 3mm ball end
            obj.pathType = new Selectable(["Linear", "Circular", "Contour"]);
            obj.angle = 0;
            obj.ellipsis = 0;
            obj.curveResolution = 100;
            obj.overlap = 80;
            obj.valley = .4;    //min rating of the valleys for the contour path
            obj.sensitivity = .25;   //0: only large valleys, 1: small details, 2: everything including noise
            obj.stepdown = +engraveDepth.value;
            obj.tolerance = .01;
            addBoundsSettings(obj);
            break;
        case "cmdGcodePocket":
            obj.levelCount = 2;
            obj.tool = "Endmill_4mm";
            obj.clearTool = "Endmill_4mm";
            obj.clearOverlap = 80;
            obj.stepdown = +engraveDepth.value;
            obj.tolerance = .01;
            addBoundsSettings(obj);
            break;
        case "cmdGcodeEngrave":
            obj.stamp = false;  //mirrored and inverted for printing
            obj.levelCount = 2;
            obj.tool = "V-Bit_30deg";
            obj.clearing = true;
            obj.clearTool = "Endmill_4mm";
            obj.clearOverlap = 80;
            obj.stepdown = +engraveDepth.value;
            obj.space = .2;
            obj.tolerance = .01;
            addBoundsSettings(obj);
            break;
    }

    commandsQueue.push(obj);
    updateCommandView();
    updateInspector();
    executeCommands();
}

function setImageView(viewType) {
    selectedImageView = viewType;
    if (viewType == "2D")
        button2d.classList = ['selectedButton'], button3d.classList = ['deselectedButton'];
    else
        button2d.classList = ['deselectedButton'], button3d.classList = ['selectedButton'];
    updateImageCanvas();
}
