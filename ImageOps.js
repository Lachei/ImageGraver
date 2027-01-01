// WebGL2 implementation of all image operations.
// Every image is a texture in the context of the 3d view (see webgl.js), so results can be displayed and
// reused by following commands without ever being copied to the cpu.
// Only data needed for the path creation is read back to the cpu.
// Texel (0, 0) is the top left image pixel, all shaders work directly in pixel coordinates.

const MAX_PREVIEW_SIZE = 4096;

let gpu = null;     // {programs, vao, framebuffer, maxSize}, set by initImageOps
let liveImages = new Set();

// 8 bit images have 1 (grey) or 4 (rgba) channels, float images are used for intermediate results
class GpuImage{
    constructor(cols, rows, channels, isFloat = false, format = 0){
        cols = Math.floor(cols);
        rows = Math.floor(rows);
        if(!(cols > 0 && rows > 0)) throw new Error("Image has no pixels (" + cols + "x" + rows + ").");
        if(cols > gpu.maxSize || rows > gpu.maxSize)
            throw new Error("Image too large (" + cols + "x" + rows + "), the graphics card supports up to " + gpu.maxSize + " pixels per side.");
        this.cols = cols;
        this.rows = rows;
        this.channels = channels;
        this.texture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, this.texture);
        format = format || (isFloat ? (channels == 1 ? gl.R32F : gl.RGBA32F) : (channels == 1 ? gl.R8 : gl.RGBA8));
        gl.texStorage2D(gl.TEXTURE_2D, 1, format, cols, rows);
        const filter = isFloat ? gl.NEAREST : gl.LINEAR;
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        liveImages.add(this);
    }
    delete(){
        if(liveImages.delete(this)) gl.deleteTexture(this.texture);
    }
}

// deletes all images which are not contained in the iterable usedImages
function deleteUnusedImages(usedImages){
    const used = new Set(usedImages);
    for(const image of [...liveImages])
        if(!used.has(image)) image.delete();
}

// has to be called after initGl, and again after a lost context was restored
function initImageOps(){
    liveImages.clear();
    gpu = null;
    if(!gl) return;
    if(!gl.getExtension('EXT_color_buffer_float')){
        alert('Your browser or graphics card does not support rendering to float textures (EXT_color_buffer_float), which is needed for the image calculations.');
        return;
    }
    gpu = {
        programs: new Map(),
        vao: gl.createVertexArray(),
        framebuffer: gl.createFramebuffer(),
        maxSize: Math.min(gl.getParameter(gl.MAX_TEXTURE_SIZE), ...gl.getParameter(gl.MAX_VIEWPORT_DIMS))
    };
}

// ----------------------------------------------------------------------------------------
// render pass helpers
// ----------------------------------------------------------------------------------------

const FULLSCREEN_VS = `#version 300 es
void main(void){
    gl_Position = vec4(vec2((gl_VertexID << 1) & 2, gl_VertexID & 2) * 2. - 1., 0, 1);
}`;

const FS_HEADER = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
out vec4 outCol;
#define PIXEL ivec2(gl_FragCoord.xy)
// not all graphics drivers round correctly when writing to 8 bit images
#define TO_BYTE(v) (floor(clamp(v, 0., 1.) * 255. + .5) / 255.)
`;

function getProgram(vsSource, fsSource){
    const key = vsSource + fsSource;
    if(!gpu.programs.has(key)){
        const program = initShaderProgram(gl, vsSource, FS_HEADER + fsSource);
        if(!program) throw new Error("Shader compilation failed.");
        const uniforms = {};
        const count = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
        for(let i = 0; i < count; ++i){
            const info = gl.getActiveUniform(program, i);
            uniforms[info.name] = {type: info.type, location: gl.getUniformLocation(program, info.name)};
        }
        gpu.programs.set(key, {program: program, uniforms: uniforms});
    }
    return gpu.programs.get(key);
}

function useProgram(vsSource, fsSource, values){
    const {program, uniforms} = getProgram(vsSource, fsSource);
    gl.useProgram(program);
    let unit = 0;
    for(const name in uniforms){
        const {type, location} = uniforms[name];
        const value = values[name];
        if(value === undefined) throw new Error("Missing shader uniform " + name);
        switch(type){
            case gl.SAMPLER_2D:
                gl.activeTexture(gl.TEXTURE0 + unit);
                gl.bindTexture(gl.TEXTURE_2D, value.texture);
                gl.uniform1i(location, unit++);
                break;
            case gl.FLOAT: gl.uniform1f(location, value); break;
            case gl.FLOAT_VEC2: gl.uniform2fv(location, value); break;
            case gl.INT: gl.uniform1i(location, value); break;
            case gl.INT_VEC2: gl.uniform2iv(location, value); break;
            default: throw new Error("Unhandled uniform type for " + name);
        }
    }
    gl.activeTexture(gl.TEXTURE0);
}

// binds target (null for the canvas) and resets all state which could be left over from other draws
function bindTarget(target){
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.BLEND);
    gl.bindVertexArray(gpu.vao);
    if(target){
        gl.bindFramebuffer(gl.FRAMEBUFFER, gpu.framebuffer);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, target.texture, 0);
        gl.viewport(0, 0, target.cols, target.rows);
    }
    else{
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    }
}

function unbindTarget(){
    gl.bindVertexArray(null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
}

// evaluates the fragment shader for every pixel of target. Returns target
function runPass(target, fsSource, uniforms){
    useProgram(FULLSCREEN_VS, fsSource, uniforms);
    bindTarget(target);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    unbindTarget();
    return target;
}

function checkContext(){
    if(gl.isContextLost()) throw new Error("The graphics context was lost during the calculation.");
}

// resolves as soon as the gpu finished all work issued so far, keeps the page responsive in the meantime
async function gpuFinished(){
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    while(true){
        await new Promise(resolve => setTimeout(resolve, 0));
        checkContext();
        const status = gl.clientWaitSync(sync, 0, 0);
        if(status == gl.WAIT_FAILED) throw new Error("Waiting for the graphics card failed.");
        if(status != gl.TIMEOUT_EXPIRED) break;
    }
    gl.deleteSync(sync);
}

// Four values of the first channel per pixel
const PACK_FS = `
uniform sampler2D uImage;
void main(void){
    ivec2 size = textureSize(uImage, 0);
    int start = 4 * (PIXEL.y * ((size.x + 3) / 4) + PIXEL.x);
    vec4 values;
    for(int i = 0; i < 4; ++i){
        int index = min(start + i, size.x * size.y - 1);
        values[i] = texelFetch(uImage, ivec2(index % size.x, index / size.x), 0).r;
    }
    outCol = values;
}`;

// Reads the first channel of an image. Returns one value per pixel, floats for float images and bytes otherwise
// Reading images with a single channel directly is very slow, as the graphics driver has to convert them to 4 channels
async function readChannel(image, isFloat){
    const count = image.cols * image.rows, cols = Math.ceil(image.cols / 4);
    const packed = runPass(new GpuImage(cols, Math.ceil(count / 4 / cols), 4, isFloat), PACK_FS, {uImage: image});
    try{
        return (await readImage(packed, isFloat)).subarray(0, count);
    }
    finally{
        packed.delete();
    }
}

// Reads the first rows of an image with 4 channels. Returns 4 values per pixel, floats for float images and bytes otherwise
async function readImage(image, isFloat, rows = image.rows){
    const data = isFloat ? new Float32Array(image.cols * rows * 4) : new Uint8Array(image.cols * rows * 4);
    const buffer = gl.createBuffer();
    try{
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
        gl.bufferData(gl.PIXEL_PACK_BUFFER, data.byteLength, gl.STREAM_READ);
        bindTarget(image);
        gl.readPixels(0, 0, image.cols, rows, gl.RGBA, isFloat ? gl.FLOAT : gl.UNSIGNED_BYTE, 0);
        unbindTarget();
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        await gpuFinished();
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, buffer);
        gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, data);
        checkContext();
    }
    finally{
        gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
        gl.deleteBuffer(buffer);
    }
    return data;
}

// ----------------------------------------------------------------------------------------
// image creation and display
// ----------------------------------------------------------------------------------------

// source is a loaded html image
function imageFromHtmlImage(source){
    // drawing to a canvas first applies the image orientation and decodes all formats to rgba
    const canvas = document.createElement('canvas');
    canvas.width = source.naturalWidth;
    canvas.height = source.naturalHeight;
    const image = new GpuImage(canvas.width, canvas.height, 4);
    canvas.getContext('2d').drawImage(source, 0, 0);
    gl.bindTexture(gl.TEXTURE_2D, image.texture);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, canvas);
    return image;
}

// data contains one byte per pixel
function greyImageFromBytes(cols, rows, data){
    const image = new GpuImage(cols, rows, 1);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.bindTexture(gl.TEXTURE_2D, image.texture);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, cols, rows, gl.RED, gl.UNSIGNED_BYTE, data);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    return image;
}

const DISPLAY_FS = `
uniform sampler2D uImage;
uniform vec2 uSize;
uniform int uGrey;
void main(void){
    vec2 pos = gl_FragCoord.xy / uSize;
    vec4 col = texture(uImage, vec2(pos.x, 1. - pos.y));
    if(uGrey == 1) col = vec4(col.rrr, 1);
    outCol = vec4(col.rgb * col.a, col.a);
}`;

// draws the image to the webgl canvas in full resolution (limited to maxSize)
function drawImageToGlCanvas(image, maxSize){
    const scale = Math.min(1, maxSize / Math.max(image.cols, image.rows));
    gl.canvas.width = Math.max(1, Math.round(image.cols * scale));
    gl.canvas.height = Math.max(1, Math.round(image.rows * scale));
    runPass(null, DISPLAY_FS, {uImage: image, uSize: [gl.drawingBufferWidth, gl.drawingBufferHeight], uGrey: image.channels == 1 ? 1 : 0});
}

// shows an image in a 2d canvas
function showImage(canvas, image){
    drawImageToGlCanvas(image, MAX_PREVIEW_SIZE);
    canvas.width = gl.canvas.width;
    canvas.height = gl.canvas.height;
    canvas.getContext('2d').drawImage(gl.canvas, 0, 0);
}

// ----------------------------------------------------------------------------------------
// image operations, all return a new image
// ----------------------------------------------------------------------------------------

const COPY_FS = `
uniform sampler2D uImage;
void main(void){
    outCol = texelFetch(uImage, PIXEL, 0);
}`;

function copyImage(image){
    return runPass(new GpuImage(image.cols, image.rows, image.channels), COPY_FS, {uImage: image});
}

// averages all source pixels covered by a destination pixel
const RESIZE_AREA_FS = `
uniform sampler2D uImage;
uniform int uFloatResult;
uniform vec2 uScale;
void main(void){
    ivec2 size = textureSize(uImage, 0);
    vec2 start = floor(gl_FragCoord.xy) * uScale;
    vec2 end = min(start + uScale, vec2(size));
    ivec2 first = ivec2(floor(start + 1e-3));
    ivec2 last = min(ivec2(ceil(end - 1e-3)), size);
    vec4 sum = vec4(0);
    float weightSum = 0.;
    for(int y = first.y; y < last.y; ++y){
        float wy = min(float(y + 1), end.y) - max(float(y), start.y);
        for(int x = first.x; x < last.x; ++x){
            float w = wy * (min(float(x + 1), end.x) - max(float(x), start.x));
            sum += w * texelFetch(uImage, ivec2(x, y), 0);
            weightSum += w;
        }
    }
    sum /= weightSum;
    outCol = uFloatResult == 1 ? sum : TO_BYTE(sum);
}`;

const RESIZE_LINEAR_FS = `
uniform sampler2D uImage;
uniform vec2 uScale;
void main(void){
    ivec2 maxPos = textureSize(uImage, 0) - 1;
    vec2 pos = clamp(gl_FragCoord.xy * uScale - .5, vec2(0), vec2(maxPos));
    ivec2 p = ivec2(pos);
    ivec2 q = min(p + 1, maxPos);
    vec2 t = pos - vec2(p);
    vec4 res = mix(mix(texelFetch(uImage, p, 0), texelFetch(uImage, ivec2(q.x, p.y), 0), t.x),
                   mix(texelFetch(uImage, ivec2(p.x, q.y), 0), texelFetch(uImage, q, 0), t.x), t.y);
    outCol = TO_BYTE(res);
}`;

function resizeImage(image, scaleFactor, floatResult = false){
    const result = new GpuImage(image.cols * scaleFactor, image.rows * scaleFactor, image.channels, floatResult);
    const scale = [image.cols / result.cols, image.rows / result.rows];
    return runPass(result, scaleFactor > 1 ? RESIZE_LINEAR_FS : RESIZE_AREA_FS, {uImage: image, uScale: scale, uFloatResult: floatResult ? 1 : 0});
}

// fixed point conversion with the bt.601 weights
const GREY_FS = `
uniform sampler2D uImage;
void main(void){
    ivec3 c = ivec3(texelFetch(uImage, PIXEL, 0).rgb * 255. + .5);
    outCol = vec4(float((c.r * 9798 + c.g * 19235 + c.b * 3735 + 16384) >> 15) / 255.);
}`;

function convertToGrey(image){
    return runPass(new GpuImage(image.cols, image.rows, 1), GREY_FS, {uImage: image});
}

const BLUR_FS = `
uniform sampler2D uImage;
uniform sampler2D uKernel;
uniform ivec2 uDir;
uniform int uFloatResult;
int reflectPos(int p, int size){   // mirrors at the border pixels without repeating them
    if(size == 1) return 0;
    int period = 2 * (size - 1);
    p = abs(p) % period;
    return p < size ? p : period - p;
}
void main(void){
    ivec2 size = textureSize(uImage, 0);
    int radius = textureSize(uKernel, 0).x - 1;
    vec4 sum = texelFetch(uImage, PIXEL, 0) * texelFetch(uKernel, ivec2(0), 0).r;
    for(int i = 1; i <= radius; ++i){
        ivec2 a = PIXEL - i * uDir;
        ivec2 b = PIXEL + i * uDir;
        a = ivec2(reflectPos(a.x, size.x), reflectPos(a.y, size.y));
        b = ivec2(reflectPos(b.x, size.x), reflectPos(b.y, size.y));
        sum += (texelFetch(uImage, a, 0) + texelFetch(uImage, b, 0)) * texelFetch(uKernel, ivec2(i, 0), 0).r;
    }
    outCol = uFloatResult == 1 ? sum : TO_BYTE(sum);
}`;

// returns the center and the right half of a normalized gaussian kernel. Sigma is derived from the size
function getGaussianKernel(size){
    const smallKernels = {1: [1], 3: [.5, .25], 5: [.375, .25, .0625], 7: [.28125, .21875, .109375, .03125]};
    if(smallKernels[size]) return new Float32Array(smallKernels[size]);
    const sigma = .3 * ((size - 1) * .5 - 1) + .8;
    const kernel = [];
    let sum = 0;
    for(let i = 0; i <= (size - 1) / 2; ++i){
        kernel.push(Math.exp(-i * i / (2 * sigma * sigma)));
        sum += (i == 0 ? 1 : 2) * kernel[i];
    }
    return new Float32Array(kernel.map(k => k / sum));
}

// size is the full kernel width in pixels and has to be uneven
function gaussianBlur(image, size, floatResult = false){
    const weights = getGaussianKernel(size);
    const kernel = new GpuImage(weights.length, 1, 1, true);
    gl.bindTexture(gl.TEXTURE_2D, kernel.texture);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, weights.length, 1, gl.RED, gl.FLOAT, weights);
    const horizontal = new GpuImage(image.cols, image.rows, image.channels, true);
    runPass(horizontal, BLUR_FS, {uImage: image, uKernel: kernel, uDir: [1, 0], uFloatResult: 1});
    const result = new GpuImage(image.cols, image.rows, image.channels, floatResult);
    runPass(result, BLUR_FS, {uImage: horizontal, uKernel: kernel, uDir: [0, 1], uFloatResult: floatResult ? 1 : 0});
    horizontal.delete();
    kernel.delete();
    return result;
}

// reduces blocks of 8x8 pixels to their minimum (red) and maximum (green)
const MIN_MAX_FS = `
uniform sampler2D uImage;
uniform int uChannels;  // 0 if the image already contains minima and maxima
void main(void){
    ivec2 start = PIXEL * 8;
    ivec2 end = min(start + 8, textureSize(uImage, 0));
    vec2 res = vec2(1e30, -1e30);
    for(int y = start.y; y < end.y; ++y){
        for(int x = start.x; x < end.x; ++x){
            vec4 c = texelFetch(uImage, ivec2(x, y), 0);
            if(uChannels == 1) c = c.rrrr;
            if(uChannels == 0) c = c.rgrg;
            res.x = min(res.x, min(min(c.r, c.g), min(c.b, c.a)));
            res.y = max(res.y, max(max(c.r, c.g), max(c.b, c.a)));
        }
    }
    outCol = vec4(res, 0, 0);
}`;

const NORMALIZE_FS = `
uniform sampler2D uImage;
uniform sampler2D uMinMax;
void main(void){
    vec2 minMax = texelFetch(uMinMax, ivec2(0), 0).rg;
    float range = minMax.y - minMax.x;
    outCol = range > 0. ? TO_BYTE((texelFetch(uImage, PIXEL, 0) - minMax.x) / range) : vec4(0);
}`;

function normalizeImage(image){
    let minMax = image;
    do{
        const reduced = new GpuImage(Math.ceil(minMax.cols / 8), Math.ceil(minMax.rows / 8), 4, true);
        runPass(reduced, MIN_MAX_FS, {uImage: minMax, uChannels: minMax === image ? image.channels : 0});
        if(minMax !== image) minMax.delete();
        minMax = reduced;
    } while(minMax.cols > 1 || minMax.rows > 1);
    const result = new GpuImage(image.cols, image.rows, image.channels);
    runPass(result, NORMALIZE_FS, {uImage: image, uMinMax: minMax});
    minMax.delete();
    return result;
}

const INVERT_FS = `
uniform sampler2D uImage;
void main(void){
    vec4 c = texelFetch(uImage, PIXEL, 0);
    outCol = vec4(1. - c.rgb, c.a);
}`;

function invertImage(image){
    return runPass(new GpuImage(image.cols, image.rows, image.channels), INVERT_FS, {uImage: image});
}

const COLOR_TRANSFORM_FS = `
uniform sampler2D uImage;
uniform float uContrast;
uniform float uBrightness;
uniform float uGamma;
void main(void){
    float v = texelFetch(uImage, PIXEL, 0).r * uContrast + uBrightness;
    if(uGamma == 0.) v = 1.;
    else if(v == 0.) v = uGamma > 0. ? 0. : 1.;
    else if(v > 0.) v = pow(v, uGamma);
    else if(uGamma == floor(uGamma)) v = pow(-v, uGamma) * (mod(uGamma, 2.) == 1. ? -1. : 1.);
    else v = 0.;    // not defined for negative values
    outCol = vec4(TO_BYTE(v));
}`;

function colorTransform(image, contrast, brightness, gamma){
    return runPass(new GpuImage(image.cols, image.rows, 1), COLOR_TRANSFORM_FS,
        {uImage: image, uContrast: contrast, uBrightness: brightness, uGamma: gamma});
}

// Scatters one point per pixel into the histogram bin of its value. Half float targets are the only float
// targets with guaranteed blending support and count exactly up to 2048, thus every block of 2048 pixels
// gets its own histogram. The histograms are summed up in the lookup table shader.
const HISTOGRAM_BLOCK = 2048;
const HISTOGRAM_VS = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2D;
uniform sampler2D uImage;
uniform ivec2 uBlocks;
void main(void){
    int cols = textureSize(uImage, 0).x;
    int value = int(texelFetch(uImage, ivec2(gl_VertexID % cols, gl_VertexID / cols), 0).r * 255. + .5);
    int block = gl_VertexID / ${HISTOGRAM_BLOCK};
    vec2 pos = vec2(block % uBlocks.x * 256 + value, block / uBlocks.x) + .5;
    gl_Position = vec4(pos / vec2(uBlocks.x * 256, uBlocks.y) * 2. - 1., 0, 1);
    gl_PointSize = 1.;
}`;
const HISTOGRAM_FS = `
void main(void){
    outCol = vec4(1);
}`;

const HISTOGRAM_SUM_FS = `
uniform sampler2D uHistograms;
void main(void){
    ivec2 size = textureSize(uHistograms, 0);
    int sum = 0;
    for(int y = 0; y < size.y; ++y)
        for(int x = PIXEL.x; x < size.x; x += 256)
            sum += int(texelFetch(uHistograms, ivec2(x, y), 0).r + .5);
    outCol = vec4(float(sum));
}`;

const EQUALIZE_LUT_FS = `
uniform sampler2D uHistogram;
void main(void){
    int first = -1, firstCount = 0, total = 0, sum = 0;
    for(int i = 0; i < 256; ++i){
        int count = int(texelFetch(uHistogram, ivec2(i, 0), 0).r);
        if(first < 0 && count > 0) first = i, firstCount = count;
        total += count;
        if(i <= PIXEL.x) sum += count;
    }
    if(total == firstCount) outCol = vec4(float(first) / 255.);     // only a single value in the image
    else outCol = vec4(TO_BYTE(float(max(sum - firstCount, 0)) / float(total - firstCount)));
}`;

const LUT_FS = `
uniform sampler2D uImage;
uniform sampler2D uLut;
void main(void){
    outCol = texelFetch(uLut, ivec2(int(texelFetch(uImage, PIXEL, 0).r * 255. + .5), 0), 0);
}`;

function equalizeHistogram(image){
    const pixels = image.cols * image.rows;
    const blockCount = Math.ceil(pixels / HISTOGRAM_BLOCK);
    const blocksX = Math.ceil(blockCount / gpu.maxSize);
    const blocks = [blocksX, Math.ceil(blockCount / blocksX)];
    const histograms = new GpuImage(blocks[0] * 256, blocks[1], 1, true, gl.R16F);

    useProgram(HISTOGRAM_VS, HISTOGRAM_FS, {uImage: image, uBlocks: blocks});
    bindTarget(histograms);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.drawArrays(gl.POINTS, 0, pixels);
    gl.disable(gl.BLEND);
    unbindTarget();

    const histogram = runPass(new GpuImage(256, 1, 1, true), HISTOGRAM_SUM_FS, {uHistograms: histograms});
    const lut = runPass(new GpuImage(256, 1, 1), EQUALIZE_LUT_FS, {uHistogram: histogram});
    const result = runPass(new GpuImage(image.cols, image.rows, 1), LUT_FS, {uImage: image, uLut: lut});
    histograms.delete();
    histogram.delete();
    lut.delete();
    return result;
}

// ----------------------------------------------------------------------------------------
// path operations
// ----------------------------------------------------------------------------------------

// every instance is a one pixel wide antialiased quad from one path point to the next
const PATH_OVERLAY_VS = `#version 300 es
precision highp float;
layout(location = 0) in vec3 aStart;    // x, depth, y
layout(location = 1) in vec3 aEnd;
uniform vec2 uWorldToPixel;
uniform float uOffset;
uniform vec2 uSize;
out float vOffset;
void main(void){
    gl_Position = vec4(2, 2, 2, 1);     // clipped
    vOffset = 0.;
    vec2 a = aStart.xz * uWorldToPixel + uOffset;
    vec2 b = aEnd.xz * uWorldToPixel + uOffset;
    float len = length(b - a);
    if(aStart.y > 0. || aEnd.y > 0. || len == 0.) return;   // ignoring travel paths
    vec2 nor = vec2(a.y - b.y, b.x - a.x) / len;
    vOffset = (gl_VertexID & 1) == 0 ? -1. : 1.;
    vec2 pos = ((gl_VertexID & 2) == 0 ? a : b) + nor * vOffset;
    gl_Position = vec4(pos / uSize * 2. - 1., 0, 1);
}`;
const PATH_OVERLAY_FS = `
in float vOffset;
void main(void){
    outCol = vec4(1, 0, 1, 1. - abs(vOffset));
}`;

// returns a copy of the image with the path drawn on top. pathBuffers are created with getGlBuffersPath
// for contour paths the workpiece ends at the outer borders of the pixels, for all other paths at the pixel centers
function drawPathOnImage(image, pathBuffers, width, height, isContour = false){
    const result = copyImage(image);
    if(pathBuffers.vertexCount < 2) return result;
    useProgram(PATH_OVERLAY_VS, PATH_OVERLAY_FS, {
        uWorldToPixel: isContour ? [image.cols / width, image.rows / height] : [(image.cols - 1) / width, (image.rows - 1) / height],
        uOffset: isContour ? 0 : 1, uSize: [image.cols, image.rows]});
    bindTarget(result);
    gl.bindBuffer(gl.ARRAY_BUFFER, pathBuffers.position);
    for(let i = 0; i < 2; ++i){
        gl.enableVertexAttribArray(i);
        gl.vertexAttribPointer(i, 3, gl.FLOAT, false, 12, 12 * i);
        gl.vertexAttribDivisor(i, 1);
    }
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, pathBuffers.vertexCount - 1);
    gl.disable(gl.BLEND);
    for(let i = 0; i < 2; ++i) gl.disableVertexAttribArray(i);
    unbindTarget();
    return result;
}

// tool surface and depth of the relief, used by all shaders calculating tool depths
const TOOL_SHAPE = `uniform float uToolRadius;
uniform float uSlope;           // rise of the tool surface per mm distance to the center (V-Bit)
uniform int uBall;              // 1 if the tool tip is a half sphere
uniform float uDepth;
float depthAt(ivec2 p){
    return (texelFetch(uImage, p, 0).r - 1.) * uDepth;
}
// height of the tool surface above the tool tip
float toolHeight(float dist){
    if(uBall == 1) return uToolRadius - sqrt(max(uToolRadius * uToolRadius - dist * dist, 0.));
    return dist * uSlope;
}`;

// Calculates how deep the tool can go at a path point without cutting into the relief anywhere below the tool
const TOOL_DEPTH_FS = `
uniform sampler2D uImage;
uniform sampler2D uPoints;      // xy: closest pixel, zw: offset from this pixel
uniform vec2 uPixelSize;        // in mm
uniform ivec2 uExpansion;       // tool radius in pixels
${TOOL_SHAPE}
void main(void){
    ivec2 maxPos = textureSize(uImage, 0) - 1;
    vec4 point = texelFetch(uPoints, PIXEL, 0);
    ivec2 center = ivec2(point.xy);
    vec2 offset = point.zw;

    ivec2 p = clamp(center, ivec2(0), maxPos);
    ivec2 q = clamp(center + 1, ivec2(0), maxPos);
    vec2 t = clamp(offset, 0., 1.);
    float depth = mix(mix(depthAt(p), depthAt(ivec2(q.x, p.y)), t.x),
                      mix(depthAt(ivec2(p.x, q.y)), depthAt(q), t.x), t.y);
    depth = max(depth, -uDepth);

    ivec2 start = max(center - uExpansion, ivec2(0));
    ivec2 end = min(center + uExpansion, maxPos);
    for(int y = start.y; y <= end.y; ++y){
        for(int x = start.x; x <= end.x; ++x){
            float dist = length((offset - vec2(ivec2(x, y) - center)) * uPixelSize);
            if(dist > uToolRadius) continue;
            depth = max(depth, depthAt(ivec2(x, y)) - toolHeight(dist));
        }
    }
    outCol = vec4(depth);
}`;

// Evaluates a fragment shader for a list of points and returns a Float32Array with one value per point.
// setPoint(i, data, offset) has to write the 4 values describing point i, the shader reads them from uPoints at PIXEL
// The points are processed in batches which are adapted to the speed of the graphics card to keep the page responsive
async function evaluatePoints(count, setPoint, fsSource, uniforms, fetchesPerPoint){
    const cols = 512, maxBatch = 512 * 512;
    const results = new Float32Array(count);
    const maxRows = Math.min(Math.ceil(count / cols), maxBatch / cols);
    if(count == 0) return results;
    const pointImage = new GpuImage(cols, maxRows, 4, true);
    const resultImage = new GpuImage(cols, maxRows, 4, true);
    const batchData = new Float32Array(cols * maxRows * 4);
    let batch = Math.max(1, Math.floor(2e7 / fetchesPerPoint));
    for(let start = 0; start < count;){
        batch = Math.min(batch, cols * maxRows);
        const size = Math.min(batch, count - start);
        // small batches only use a part of a single row
        const usedCols = Math.min(size, cols), rows = Math.ceil(size / cols);
        for(let i = 0; i < size; ++i)
            setPoint(start + i, batchData, 4 * i);
        gl.bindTexture(gl.TEXTURE_2D, pointImage.texture);
        gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, usedCols, rows, gl.RGBA, gl.FLOAT, batchData);
        const time = performance.now();
        useProgram(FULLSCREEN_VS, fsSource, {...uniforms, uPoints: pointImage});
        bindTarget(resultImage);
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(0, 0, usedCols, rows);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        gl.disable(gl.SCISSOR_TEST);
        unbindTarget();
        const result = await readImage(resultImage, true, rows);
        for(let i = 0; i < size; ++i)
            results[start + i] = result[4 * i];
        start += size;
        const elapsed = performance.now() - time;
        if(elapsed < 50) batch *= 2;
        else if(elapsed > 200) batch = Math.max(1, batch >> 1);
    }
    pointImage.delete();
    resultImage.delete();
    return results;
}

// points contains x and y in pixel coordinates for each path point, returns a Float32Array with one depth per point
function getToolDepths(image, points, pixelSize, toolRadius, expansion, slope, isBall, workDepth){
    const setPoint = (i, data, offset) => {
        const x = points[2 * i], y = points[2 * i + 1];
        const px = Math.trunc(x), py = Math.trunc(y);
        data[offset] = px;
        data[offset + 1] = py;
        data[offset + 2] = x - px;
        data[offset + 3] = y - py;
    };
    return evaluatePoints(points.length / 2, setPoint, TOOL_DEPTH_FS, {uImage: image, uPixelSize: pixelSize, uExpansion: expansion,
        uToolRadius: toolRadius, uSlope: slope, uBall: isBall ? 1 : 0, uDepth: workDepth}, (2 * expansion[0] + 1) * (2 * expansion[1] + 1));
}

// ----------------------------------------------------------------------------------------
// valley detection, see createContourPath in Paths.js
// ----------------------------------------------------------------------------------------

// Depth a tool can reach at every pixel
const TOOL_SURFACE_FS = `
uniform sampler2D uImage;
uniform vec2 uPixelSize;        // in mm
uniform ivec2 uExpansion;       // tool radius in pixels
${TOOL_SHAPE}
void main(void){
    ivec2 start = max(PIXEL - uExpansion, ivec2(0));
    ivec2 end = min(PIXEL + uExpansion, textureSize(uImage, 0) - 1);
    float depth = depthAt(PIXEL);
    for(int y = start.y; y <= end.y; ++y){
        for(int x = start.x; x <= end.x; ++x){
            float dist = length(vec2(ivec2(x, y) - PIXEL) * uPixelSize);
            if(dist > uToolRadius) continue;
            depth = max(depth, depthAt(ivec2(x, y)) - toolHeight(dist));
        }
    }
    outCol = vec4(depth);
}`;

// Average of the relief and the depth a cone can reach (which can be a smaller image). Narrow valleys are only visible in the
// relief, the center of valleys with a flat bottom only in the reachable depth
const VALLEY_SURFACE_FS = `
uniform sampler2D uRelief;
uniform sampler2D uReachable;
uniform float uDepth;
// cubic b-spline, linear interpolation would create edges which look like valleys
vec4 getWeights(float t){
    float s = 1. - t;
    return vec4(s * s * s, 4. - 6. * t * t + 3. * t * t * t, 4. - 6. * s * s + 3. * s * s * s, t * t * t) / 6.;
}
void main(void){
    ivec2 size = textureSize(uReachable, 0);
    vec2 pos = gl_FragCoord.xy * vec2(size) / vec2(textureSize(uRelief, 0)) - .5;
    ivec2 p = ivec2(floor(pos));
    vec4 wx = getWeights(pos.x - floor(pos.x)), wy = getWeights(pos.y - floor(pos.y));
    float reachable = 0.;
    for(int y = 0; y < 4; ++y)
        for(int x = 0; x < 4; ++x)
            reachable += wx[x] * wy[y] * texelFetch(uReachable, clamp(p + ivec2(x, y) - 1, ivec2(0), size - 1), 0).r;
    outCol = vec4(.5 * (reachable + (texelFetch(uRelief, PIXEL, 0).r - 1.) * uDepth));
}`;

// The bottom line of a valley is where the slope across the valley changes its sign.
// Returns the direction across the valley (xy, 0 if there is no valley), the slope in this direction (z) and the rating of the
// valley (w): curvature * (1 - slope along the valley), thus shallow valleys on flat areas are rated higher than creases running
// down the sides of the relief. A curvature of 1 is a valley with the reference radius, see getValleys
const VALLEY_FS = `
uniform sampler2D uSurface;
uniform float uReference;       // reference radius in pixels
uniform float uRadius;          // radius of the smallest valleys in pixels
uniform float uPixelSize;       // in mm
uniform float uMinHeight;       // valleys with lower sides are only caused by the limited amount of grey values
float at(ivec2 p){
    return texelFetch(uSurface, clamp(p, ivec2(0), textureSize(uSurface, 0) - 1), 0).r;
}
float sampleAt(vec2 pos){
    ivec2 p = ivec2(floor(pos));
    vec2 t = pos - floor(pos);
    return mix(mix(at(p), at(p + ivec2(1, 0)), t.x), mix(at(p + ivec2(0, 1)), at(p + 1), t.x), t.y);
}
void main(void){
    ivec2 p = PIXEL, dx = ivec2(1, 0), dy = ivec2(0, 1);
    float center = at(p);
    vec2 gradient = .5 * vec2(at(p + dx) - at(p - dx), at(p + dy) - at(p - dy));
    float xx = at(p + dx) + at(p - dx) - 2. * center;
    float yy = at(p + dy) + at(p - dy) - 2. * center;
    float xy = .25 * (at(p + 1) + at(p - 1) - at(p + dx - dy) - at(p - dx + dy));
    // direction of the largest curvature
    float d = .5 * (xx - yy), root = sqrt(d * d + xy * xy);
    outCol = vec4(0);
    float curvature = .5 * (xx + yy) + root;
    if(curvature <= 1e-6) return;
    vec2 dir = d >= 0. ? vec2(d + root, xy) : vec2(xy, root - d);
    dir = root > 0. ? normalize(dir) : vec2(1, 0);
    // round ends of valleys and other bowls: the height lines are large arcs, there is no distinct bottom line
    float slope = abs(dot(gradient, vec2(-dir.y, dir.x)));
    if(slope > uRadius * curvature) return;
    vec2 sides = vec2(center);
    for(float dist = 1.; dist < 2. * uReference + 1.; dist = max(dist + 1., dist * 1.2))
        sides = max(sides, vec2(sampleAt(vec2(p) + dist * dir), sampleAt(vec2(p) - dist * dir)));
    if(min(sides.x, sides.y) - center < uMinHeight) return;
    float rating = curvature * uReference / uPixelSize * max(1. - slope / uPixelSize, 0.);
    outCol = vec4(dir, dot(gradient, dir), rating);
}`;

// Searches the valleys independent of the used tool. radius is the size of the valleys (in mm), searches contains for each search
// the size of the smallest valleys relative to it (detail, 0 - 1) and the min height of their sides in grey values (minHeight)
// The search is done on a smaller image if the valleys cover many pixels. Yields for each search the size of this image and the
// result of VALLEY_FS for all of its pixels
async function* getValleys(image, workWidth, workHeight, workDepth, radius, searches){
    const MAX_RADIUS = 8, MAX_PIXELS = 4e6;
    const CONE_SLOPE = 1 / Math.tan(15 / 180 * Math.PI);    // cone with an angle of 30 degrees
    const resize = size => {
        const scale = Math.min(1, MAX_RADIUS / (size * image.cols / workWidth), Math.sqrt(MAX_PIXELS / (image.cols * image.rows)));
        return resizeImage(image, Math.max(scale, Math.min(1, 4 / Math.min(image.cols, image.rows))), true);
    };
    const smooth = (input, size) => {
        const pixels = size * input.cols / workWidth;     // no smoothing for details smaller than a pixel
        const result = gaussianBlur(input, 2 * Math.max(pixels < .99 ? 0 : 1, Math.round(.6 * pixels)) + 1, true);
        input.delete();
        return result;
    };
    const coarse = resize(radius);
    const pixelSize = [workWidth / coarse.cols, workHeight / coarse.rows];
    const reachable = smooth(runPass(new GpuImage(coarse.cols, coarse.rows, 1, true), TOOL_SURFACE_FS, {uImage: coarse,
        uPixelSize: pixelSize, uExpansion: pixelSize.map(s => Math.ceil(radius / s)), uToolRadius: radius, uSlope: CONE_SLOPE,
        uBall: 0, uDepth: workDepth}), radius);
    coarse.delete();
    try{
        for(const {detail, minHeight} of searches){
            const relief = smooth(resize(radius * detail), radius * detail);
            const {cols, rows} = relief, cell = workWidth / cols;
            const surface = runPass(new GpuImage(cols, rows, 1, true), VALLEY_SURFACE_FS, {uRelief: relief, uReachable: reachable, uDepth: workDepth});
            relief.delete();
            const valleys = runPass(new GpuImage(cols, rows, 4, true), VALLEY_FS, {uSurface: surface, uReference: radius / cell,
                uRadius: Math.max(1, radius * detail / cell), uPixelSize: cell, uMinHeight: minHeight * workDepth / 255});
            surface.delete();
            let data;
            try{
                data = await readImage(valleys, true);
            }
            finally{
                valleys.delete();
            }
            yield {cols: cols, rows: rows, data: data};
        }
    }
    finally{
        reachable.delete();
    }
}

// ----------------------------------------------------------------------------------------
// operations for contour paths, see ContourPaths.js
// ----------------------------------------------------------------------------------------

const REDUCE_LEVELS_FS = `
uniform sampler2D uImage;
uniform sampler2D uLut;  // level of each grey value
uniform int uStamp;     // stamps are mirrored and inverted
void main(void){
    ivec2 p = PIXEL;
    if(uStamp == 1) p.x = textureSize(uImage, 0).x - 1 - p.x;
    float v = texelFetch(uLut, ivec2(int(texelFetch(uImage, p, 0).r * 255. + .5), 0), 0).r;
    outCol = vec4(uStamp == 1 ? 1. - v : v);
}`;

// levels are the grey values of the levels from 255 down to 0, thresholds the borders between them
function reduceLevels(image, levels, thresholds, isStamp){
    const values = Uint8Array.from({length: 256}, (_, v) => Math.round(levels[thresholds.filter(t => v <= t).length]));
    const lut = new GpuImage(256, 1, 1);
    gl.bindTexture(gl.TEXTURE_2D, lut.texture);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, 256, 1, gl.RED, gl.UNSIGNED_BYTE, values);
    const result = runPass(new GpuImage(image.cols, image.rows, 1), REDUCE_LEVELS_FS, {uImage: image, uLut: lut, uStamp: isStamp ? 1 : 0});
    lut.delete();
    return result;
}

// one byte per pixel
function readGreyImage(image){
    return readChannel(image, false);
}

// stores 4 values per segment (x and y of start and end)
function createSegmentImage(segments){
    const cols = 1024, count = segments.length / 4, rows = Math.max(1, Math.ceil(count / cols));
    const data = new Float32Array(cols * rows * 4);
    data.set(segments);
    const image = new GpuImage(cols, rows, 4, true);
    gl.bindTexture(gl.TEXTURE_2D, image.texture);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, cols, rows, gl.RGBA, gl.FLOAT, data);
    return image;
}

// jump flooding: each pixel takes the closest seed of the 9 pixels in the distance of uStep
const FLOOD_FS = `
uniform sampler2D uSeeds;       // index of the closest seed, -1 if there is none yet
uniform sampler2D uSegments;
uniform int uUseSegments;       // seeds are either indices of segments or pixel indices
uniform int uStep;
uniform float uScale;           // the distance times this is written if it is not 0, otherwise the seed
float distanceTo(float seed){
    int i = int(seed);
    vec2 p = vec2(PIXEL);
    if(uUseSegments == 0){
        int cols = textureSize(uSeeds, 0).x;
        return distance(p, vec2(i % cols, i / cols));
    }
    int cols = textureSize(uSegments, 0).x;
    vec4 s = texelFetch(uSegments, ivec2(i % cols, i / cols), 0);
    vec2 dir = s.zw - s.xy;
    float t = clamp(dot(p - s.xy, dir) / max(dot(dir, dir), 1e-12), 0., 1.);
    return distance(p, s.xy + t * dir);
}
void main(void){
    ivec2 size = textureSize(uSeeds, 0);
    float best = -1., bestDist = 1e9;
    for(int y = -1; y <= 1; ++y){
        for(int x = -1; x <= 1; ++x){
            ivec2 p = PIXEL + ivec2(x, y) * uStep;
            if(any(lessThan(p, ivec2(0))) || any(greaterThanEqual(p, size))) continue;
            float seed = texelFetch(uSeeds, p, 0).r;
            if(seed < 0.) continue;
            float d = distanceTo(seed);
            if(d < bestDist) best = seed, bestDist = d;
        }
    }
    outCol = vec4(uScale > 0. ? bestDist * uScale : best);
}`;

// Calculates the distance to the closest seed in pixels times scale for all pixels.
// Distances above maxDistance (in pixels) can be too large, limiting it needs less passes
// If segments are given (4 values each, in pixels) seedData contains segment indices, else pixel indices, -1 for no seed
async function getDistances(seedData, cols, rows, segments, scale, maxDistance = Infinity){
    let seeds = new GpuImage(cols, rows, 1, true), next = new GpuImage(cols, rows, 1, true);
    gl.bindTexture(gl.TEXTURE_2D, seeds.texture);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, cols, rows, gl.RED, gl.FLOAT, seedData);
    const segmentImage = segments ? createSegmentImage(segments) : null;
    const steps = [1];
    for(let step = 2 ** Math.ceil(Math.log2(Math.min(2 * maxDistance + 4, Math.max(cols, rows)))) / 2; step >= 1; step /= 2) steps.push(step);
    steps.push(2, 1);   // removes most of the remaining errors
    steps.forEach((step, i) => {
        runPass(next, FLOOD_FS, {uSeeds: seeds, uSegments: segmentImage || seeds, uUseSegments: segments ? 1 : 0, uStep: step,
            uScale: i == steps.length - 1 ? scale : 0});
        [seeds, next] = [next, seeds];
    });
    const distances = await readChannel(seeds, true);
    seeds.delete();
    next.delete();
    if(segmentImage) segmentImage.delete();
    return distances;
}

// Largest circle touching the outline at a point without crossing any segment by more than uTolerance
const INSCRIBED_RADIUS_FS = `
uniform sampler2D uPoints;      // xy: position on the outline, zw: normal pointing to the circle center
uniform sampler2D uSegments;
uniform int uSegmentCount;
uniform float uMaxRadius;
uniform float uTolerance;
void main(void){
    vec4 point = texelFetch(uPoints, PIXEL, 0);
    vec2 p = point.xy, n = point.zw;
    int cols = textureSize(uSegments, 0).x;
    float radius = uMaxRadius;
    for(int i = 0; i < uSegmentCount; ++i){
        vec4 s = texelFetch(uSegments, ivec2(i % cols, i / cols), 0);
        // start point of the segment, the end is the start of another segment
        vec2 d = s.xy - p;
        float height = dot(n, d) - uTolerance;
        float dist = dot(d, d) - uTolerance * uTolerance;
        if(height > 0. && dist > 0.) radius = min(radius, dist / (2. * height));
        // segment itself
        vec2 dir = s.zw - s.xy;
        float len = length(dir);
        dir /= len;
        vec2 m = vec2(-dir.y, dir.x);
        float h = uTolerance - dot(d, m);
        float c = 1. - dot(n, m);
        if(h <= 0. || c < 1e-6) continue;
        float r = h / c;
        float t = dot(r * n - d, dir);
        if(t >= 0. && t <= len) radius = min(radius, r);
    }
    outCol = vec4(radius);
}`;

// samples: 4 values per point (position and normal), segments: 4 values per segment
async function getInscribedRadii(samples, segments, maxRadius, tolerance){
    const segmentImage = createSegmentImage(segments);
    const count = segments.length / 4;
    const setPoint = (i, data, offset) => {
        for(let j = 0; j < 4; ++j) data[offset + j] = samples[4 * i + j];
    };
    const radii = await evaluatePoints(samples.length / 4, setPoint, INSCRIBED_RADIUS_FS,
        {uSegments: segmentImage, uSegmentCount: count, uMaxRadius: maxRadius, uTolerance: tolerance}, count);
    segmentImage.delete();
    return radii;
}
