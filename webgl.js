// file containing all webgl things
var gl;             //webgl context
var programInfo;    //shader infos image rendering
var programLineInfo;//shader infos for line rendering
var programMeshInfo;//shader infos for mesh rendering
var PMat;
var pitch = 45, yaw = 45;   //pitch is rotatioon around x followed by yaw rotation around y
var dist = 100;
var viewCenter = [0, 0];   //point on the horizontal plane (x and z) around which the camera rotates

function initGl(canvas){
    gl = canvas.getContext('webgl2') || canvas.getContext('experimental-webgl2');

    if(!gl){
        alert('Unable to initialize WebGL. Your browser or machine may not support it.');
        return;
    }

    const vsSource = `#version 300 es
        precision highp sampler2D;
        uniform sampler2D uImage;
        uniform float uWidth;
        uniform float uHight;
        uniform float uDepth;
        uniform mat4 uMVMat;
        uniform mat4 uPMat;
        uniform vec4 uVPos;

        out vec4 vCol;
        out vec4 vPos;
        out vec4 vViewPos;
        out float shade;

        const vec3 groundCol = vec3(.2,0,0);
        const vec3 topCol = vec3(.8,.8,1);

        void main(void){
            // every instance is a triangle strip between two image rows
            ivec2 pixel = ivec2(gl_VertexID / 2, gl_InstanceID + gl_VertexID % 2);
            vec2 size = vec2(textureSize(uImage, 0));
            float aHight = texelFetch(uImage, pixel, 0).r;
            float x = ((float(pixel.x) - .5) / (size.x - 1.) - .5) * uWidth;
            float y = ((float(pixel.y) - .5) / (size.y - 1.) - .5) * uHight;
            vec4 vertPos = vec4(x, aHight * uDepth - uDepth, y, 1);
            vPos = vertPos;
            vViewPos =  uVPos;
            gl_Position = uPMat * uMVMat * vertPos;
            vec3 col = vec3(aHight);
            if(aHight == 0.)
                col = groundCol;
            if(aHight >= 1.)
                col = topCol;
            vCol = vec4(col, 1);
            shade = 1.;
        }
    `
    const fsSource = `#version 300 es
        precision highp float;
        out vec4 outCol;
        in vec4 vCol;
        in vec4 vPos;
        in vec4 vViewPos;
        in float shade;

        const vec3 lightDir = normalize(vec3(1,1,0));
        const float ks = .2;
        const float kd = 1.;
        const float ambient = .2;

        void main(void){
            if(shade > .5){
                vec3 X = dFdx(vPos).xyz;
                vec3 Y = dFdy(vPos).xyz;
                vec3 n = normalize(cross(X,Y));
                float diff = max(dot(n, lightDir), .0);  //diffuse
                vec3 v = normalize(vViewPos.xyz - vPos.xyz);
                vec3 h = normalize(v + lightDir);
                float spec = pow(max(dot(h, n), .0), 128.);
                outCol = vec4(kd * diff * vCol.xyz + ks * spec + ambient, 1);
            }
            else{
                outCol = vec4(vCol.xyz, 1);
            }
        }
    `

    const shaderProgram = initShaderProgram(gl, vsSource, fsSource);

    programInfo = {
        program: shaderProgram,
        uniformLocations:{
            Image: gl.getUniformLocation(shaderProgram, 'uImage'),
            Width: gl.getUniformLocation(shaderProgram, 'uWidth'),
            Height: gl.getUniformLocation(shaderProgram, 'uHight'),
            Depth: gl.getUniformLocation(shaderProgram, 'uDepth'),
            MVMat: gl.getUniformLocation(shaderProgram, 'uMVMat'),
            PMat: gl.getUniformLocation(shaderProgram, 'uPMat'),
            VPos: gl.getUniformLocation(shaderProgram, 'uVPos')
        }
    }

    const vsLine = `#version 300 es
    in vec4 aPos;

    uniform mat4 uMVMat;
    uniform mat4 uPMat;
    uniform float uWidth;
    uniform float uHight;
    uniform vec4 uVPos;

    out vec4 vCol;
    out vec4 vPos;
    out vec4 vViewPos;
    out float shade;

    const vec4 lineCol = vec4(.8,.7,0,1);
    const vec4 lineColTravel = vec4(.1, .1, .1, 1);
    void main(void){
        vec4 p = aPos;
        p.w = 1.;
        p.x -= uWidth / 2.;
        p.z -= uHight / 2.;
        p.y += .03;
        vPos = p;
        vViewPos =  uVPos;
        gl_Position = uPMat * uMVMat * vPos;
	if (aPos.y > .0)
		vCol = lineColTravel;
	else
        	vCol = lineCol;
        shade = .0;
    }
    `

    const lineProgram = initShaderProgram(gl, vsLine, fsSource);
    programLineInfo = {
        program: lineProgram,
        attributeLocations:{
            pos: gl.getAttribLocation(lineProgram, 'aPos')
        },
        uniformLocations:{
            MVMat: gl.getUniformLocation(lineProgram, 'uMVMat'),
            PMat: gl.getUniformLocation(lineProgram, 'uPMat'),
            Width: gl.getUniformLocation(lineProgram, 'uWidth'),
            Height: gl.getUniformLocation(lineProgram, 'uHight'),
            VPos: gl.getUniformLocation(lineProgram, 'uVPos')
        }
    }

    const vsMesh = `#version 300 es
    in vec4 aPos;

    uniform mat4 uMVMat;
    uniform mat4 uPMat;
    uniform float uWidth;
    uniform float uHight;
    uniform float uDepth;
    uniform vec4 uVPos;

    out vec4 vCol;
    out vec4 vPos;
    out vec4 vViewPos;
    out float shade;

    void main(void){
        vPos = vec4(aPos.x - uWidth / 2., aPos.y, aPos.z - uHight / 2., 1);
        vViewPos = uVPos;
        gl_Position = uPMat * uMVMat * vPos;
        float h = clamp(1. + aPos.y / uDepth, 0., 1.);
        vCol = vec4(mix(vec3(.3, .15, .1), vec3(.8, .8, 1), h), 1);
        shade = 1.;
    }
    `
    const meshProgram = initShaderProgram(gl, vsMesh, fsSource);
    programMeshInfo = {
        program: meshProgram,
        attributeLocations:{
            pos: gl.getAttribLocation(meshProgram, 'aPos')
        },
        uniformLocations:{
            MVMat: gl.getUniformLocation(meshProgram, 'uMVMat'),
            PMat: gl.getUniformLocation(meshProgram, 'uPMat'),
            Width: gl.getUniformLocation(meshProgram, 'uWidth'),
            Height: gl.getUniformLocation(meshProgram, 'uHight'),
            Depth: gl.getUniformLocation(meshProgram, 'uDepth'),
            VPos: gl.getUniformLocation(meshProgram, 'uVPos')
        }
    }
}

//vertices is a Float32Array with x, height and y for each triangle corner
function getGlBuffersMesh(vertices){
    let positionBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW);
    return {position: positionBuffer, vertexCount: vertices.length / 3};
}

function getGlBuffersPath(path){
    let p = new Float32Array(path.length * 3);
    let c = 0;
    for(let i = 0; i < path.length; ++i){
        p[c++] = path[i].x;
        p[c++] = path[i].z;
        p[c++] = path[i].y;
    }
    let positionBuffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
    gl.bufferData(gl.ARRAY_BUFFER, p, gl.STATIC_DRAW);
    return {position: positionBuffer, vertexCount: path.length};
}

//image is a GpuImage containing the heights, lineBuffers contains the gl buffers for line drawing (optional)
//meshBuffers contains the gl buffers of a mesh which is drawn instead of the image (optional)
//mouse delta is an object with an x and y variable containing the deltas on the mouse axes and z mouse wheel input
//the optional panX and panY are the deltas in pixels by which the center of the camera is moved on the horizontal plane
function drawScene(image, lineBuffers, meshBuffers, mouseDelta, engraveInfo){
    resizeCanvasToDisplaySize(gl.canvas);
    gl.viewport(0, 0, gl.canvas.width, gl.canvas.height);
    gl.clearColor(1, 1, 1, 1.0);  // Clear to black, fully opaque
    gl.clearDepth(1.0);                 // Clear everything
    gl.enable(gl.DEPTH_TEST);           // Enable depth testing
    gl.depthFunc(gl.LEQUAL);            // Near things obscure far things

    // Clear the canvas before we start drawing on it.  
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);

    const fieldOfView = 45 * Math.PI / 180;
    const aspect = gl.canvas.clientWidth / gl.canvas.clientHeight;
    const zNear = .1;
    const zFar = 1e4;
    PMat = mat4.create();
    mat4.perspective(PMat,fieldOfView,aspect,zNear,zFar);
    
    //update yaw and pitch
    yaw -= mouseDelta.x * .1;
    if(yaw > 360 || yaw < 0) yaw = yaw % 360;
    pitch -= mouseDelta.y * .1;
    if(pitch > 90) pitch = 90;
    if(pitch < 0) pitch = 0;
    dist *= 1 + mouseDelta.z * 1e-3;
    //console.log("pitch", pitch, "yaw", yaw, "dist", dist);

    //image size
    let width, height;
    let imageAspect = image.rows / image.cols;
    if(engraveInfo.widthSelected){
        width = engraveInfo.widthHeight;
        height = width * imageAspect;
    }
    else{
        height = engraveInfo.widthHeight;
        width = height / imageAspect;
    }

    //moving the center such that the workpiece follows the mouse, the center always stays on the workpiece
    const sinYaw = Math.sin(yaw * Math.PI / 180), cosYaw = Math.cos(yaw * Math.PI / 180);
    const pixelSize = 2 * dist * Math.tan(fieldOfView / 2) / gl.canvas.clientHeight;
    const right = (mouseDelta.panX || 0) * pixelSize;
    //the plane is foreshortened when looking from the side, limited to not move too fast for flat angles
    const back = (mouseDelta.panY || 0) * pixelSize / Math.max(Math.sin(pitch * Math.PI / 180), .2);
    viewCenter[0] += right * cosYaw - back * sinYaw;
    viewCenter[1] += right * sinYaw + back * cosYaw;
    viewCenter[0] = Math.max(-width / 2, Math.min(width / 2, viewCenter[0]));
    viewCenter[1] = Math.max(-height / 2, Math.min(height / 2, viewCenter[1]));

    let MVMat = mat4.create();
    mat4.translate(MVMat, MVMat,[0,  0, -dist]);
    mat4.rotate(MVMat, MVMat, pitch * Math.PI / 180, [1, 0, 0]);
    mat4.rotate(MVMat, MVMat, yaw * Math.PI / 180, [0, 1, 0]);
    mat4.translate(MVMat, MVMat, [-viewCenter[0], 0, -viewCenter[1]]);

    //image drawing
    //binding uniform infos and shader program
    let pos = [viewCenter[0] - sinYaw * Math.cos(pitch * Math.PI / 180) * dist, Math.sin(pitch * Math.PI / 180) * dist, viewCenter[1] + cosYaw * Math.cos(pitch * Math.PI / 180) * dist, 1];
    if(meshBuffers){
        gl.bindBuffer(gl.ARRAY_BUFFER, meshBuffers.position);
        gl.vertexAttribPointer(programMeshInfo.attributeLocations.pos, 3, gl.FLOAT, false, 0, 0);
        gl.enableVertexAttribArray(programMeshInfo.attributeLocations.pos);
        gl.useProgram(programMeshInfo.program);
        gl.uniformMatrix4fv(programMeshInfo.uniformLocations.PMat, false, PMat);
        gl.uniformMatrix4fv(programMeshInfo.uniformLocations.MVMat, false, MVMat);
        gl.uniform1f(programMeshInfo.uniformLocations.Width, width);
        gl.uniform1f(programMeshInfo.uniformLocations.Height, height);
        gl.uniform1f(programMeshInfo.uniformLocations.Depth, engraveInfo.depth);
        gl.uniform4fv(programMeshInfo.uniformLocations.VPos, pos);
        gl.drawArrays(gl.TRIANGLES, 0, meshBuffers.vertexCount);
        gl.disableVertexAttribArray(programMeshInfo.attributeLocations.pos);
    }
    else{
        gl.useProgram(programInfo.program);
        gl.uniformMatrix4fv(programInfo.uniformLocations.PMat, false, PMat);
        gl.uniformMatrix4fv(programInfo.uniformLocations.MVMat, false, MVMat);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, image.texture);
        gl.uniform1i(programInfo.uniformLocations.Image, 0);
        gl.uniform1f(programInfo.uniformLocations.Width, width);
        gl.uniform1f(programInfo.uniformLocations.Height, height);
        gl.uniform1f(programInfo.uniformLocations.Depth, engraveInfo.depth);
        gl.uniform4fv(programInfo.uniformLocations.VPos, pos);
        gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 2 * image.cols, image.rows - 1);
    }

    //line drawing
    if(lineBuffers){
        const numComponents = 3;
        const type = gl.FLOAT;
        const normalize = false;
        const stride = 0;
        const offset = 0;
        gl.bindBuffer(gl.ARRAY_BUFFER, lineBuffers.position);
        gl.vertexAttribPointer(programLineInfo.attributeLocations.pos, numComponents, type, normalize, stride, offset);
        gl.enableVertexAttribArray(programLineInfo.attributeLocations.pos);

        gl.useProgram(programLineInfo.program);
        gl.uniformMatrix4fv(programLineInfo.uniformLocations.PMat, false, PMat);
        gl.uniformMatrix4fv(programLineInfo.uniformLocations.MVMat, false, MVMat);
        gl.uniform1f(programLineInfo.uniformLocations.Width, width);
        gl.uniform1f(programLineInfo.uniformLocations.Height, height);
        gl.uniform4fv(programLineInfo.uniformLocations.VPos, pos);

        gl.drawArrays(gl.LINE_STRIP, 0, lineBuffers.vertexCount);
        gl.disableVertexAttribArray(programLineInfo.attributeLocations.pos);
    }
}

// ----------------------------------------------------------------------------------------
// teh follwoing two functions are from https://mdn.github.io/webgl-examples/tutorial/sample5/index.html
// ----------------------------------------------------------------------------------------

// init shader program.
function initShaderProgram(gl, vsSource, fsSource) {
    const vertexShader = loadShader(gl, gl.VERTEX_SHADER, vsSource);
    const fragmentShader = loadShader(gl, gl.FRAGMENT_SHADER, fsSource);
  
    // Create the shader program
  
    const shaderProgram = gl.createProgram();
    gl.attachShader(shaderProgram, vertexShader);
    gl.attachShader(shaderProgram, fragmentShader);
    gl.linkProgram(shaderProgram);
  
    // If creating the shader program failed, alert
  
    if (!gl.getProgramParameter(shaderProgram, gl.LINK_STATUS)) {
      alert('Unable to initialize the shader program: ' + gl.getProgramInfoLog(shaderProgram));
      return null;
    }
  
    return shaderProgram;
}

//
// creates a shader of the given type, uploads the source and
// compiles it.
//
function loadShader(gl, type, source) {
    const shader = gl.createShader(type);
  
    // Send the source to the shader object
  
    gl.shaderSource(shader, source);
  
    // Compile the shader program
  
    gl.compileShader(shader);
  
    // See if it compiled successfully
  
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      alert('An error occurred compiling the shaders: ' + gl.getShaderInfoLog(shader));
      gl.deleteShader(shader);
      return null;
    }
  
    return shader;
}

function resizeCanvasToDisplaySize(canvas) {
    // Lookup the size the browser is displaying the canvas in CSS pixels.
    const displayWidth  = canvas.clientWidth;
    const displayHeight = canvas.clientHeight;
   
    // Check if the canvas is not the same size.
    const needResize = canvas.width  !== displayWidth ||
                       canvas.height !== displayHeight;
   
    if (needResize) {
      // Make the canvas the same size
      canvas.width  = displayWidth;
      canvas.height = displayHeight;
    }
   
    return needResize;
}
