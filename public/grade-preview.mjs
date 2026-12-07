import { makeGradeLut } from './grade.mjs';

const vertexSource = `#version 300 es
out vec2 uv;
void main() {
  vec2 point = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  uv = point;
  gl_Position = vec4(point * 2.0 - 1.0, 0.0, 1.0);
}`;

const fragmentSource = `#version 300 es
precision highp float;
precision highp sampler3D;
uniform sampler2D frame;
uniform sampler3D grade;
uniform float size;
in vec2 uv;
out vec4 result;
void main() {
  vec3 rgb = texture(frame, vec2(uv.x, 1.0 - uv.y)).rgb;
  vec3 position = (rgb * (size - 1.0) + 0.5) / size;
  result = vec4(texture(grade, position).rgb, 1.0);
}`;

function shader(gl, type, source) {
  const compiled = gl.createShader(type);
  gl.shaderSource(compiled, source);
  gl.compileShader(compiled);
  if (!gl.getShaderParameter(compiled, gl.COMPILE_STATUS)) {
    throw new Error(gl.getShaderInfoLog(compiled));
  }
  return compiled;
}

function renderer(canvas) {
  const gl = canvas.getContext('webgl2', { alpha: false, antialias: false, preserveDrawingBuffer: canvas.id === 'grade-preview' });
  if (!gl) throw new Error('WebGL 2 is unavailable.');

  const program = gl.createProgram();
  const vertex = shader(gl, gl.VERTEX_SHADER, vertexSource);
  const fragment = shader(gl, gl.FRAGMENT_SHADER, fragmentSource);
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
  gl.useProgram(program);

  function texture(unit, target) {
    gl.activeTexture(unit);
    gl.bindTexture(target, gl.createTexture());
    gl.texParameteri(target, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(target, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(target, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(target, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (target === gl.TEXTURE_3D) gl.texParameteri(target, gl.TEXTURE_WRAP_R, gl.CLAMP_TO_EDGE);
  }

  texture(gl.TEXTURE0, gl.TEXTURE_2D);
  texture(gl.TEXTURE1, gl.TEXTURE_3D);
  gl.uniform1i(gl.getUniformLocation(program, 'frame'), 0);
  gl.uniform1i(gl.getUniformLocation(program, 'grade'), 1);
  const sizeUniform = gl.getUniformLocation(program, 'size');
  gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);

  return {
    upload({ size, data }) {
      gl.activeTexture(gl.TEXTURE1);
      gl.uniform1f(sizeUniform, size);
      gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB8, size, size, size, 0, gl.RGB, gl.UNSIGNED_BYTE, data);
    },
    draw(video) {
      gl.useProgram(program);
      if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
      }
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.activeTexture(gl.TEXTURE0);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
  };
}

export function createGradePreview(video, canvas, onUnavailable) {
  const hasNativeFrames = () => typeof video.requestVideoFrameCallback === 'function';
  let currentGrade = null;
  let currentLook = null;
  let webgl;
  let frameHandle = null;
  let unavailable = false;
  let needsUpload = false;

  function cancelFrame() {
    if (frameHandle === null) return;
    if (hasNativeFrames()) video.cancelVideoFrameCallback(frameHandle);
    else cancelAnimationFrame(frameHandle);
    frameHandle = null;
  }

  function draw() {
    if (!currentGrade || unavailable || video.readyState < 2 || !video.videoWidth || video.seeking) return;
    try {
      webgl ||= renderer(canvas);
      if (needsUpload) {
        webgl.upload(makeGradeLut(currentGrade, currentLook));
        needsUpload = false;
      }
      webgl.draw(video);
      canvas.hidden = false;
    } catch (error) {
      console.warn('Live color adjustment preview is unavailable.', error);
      unavailable = true;
      canvas.hidden = true;
      cancelFrame();
      onUnavailable();
    }
  }

  function schedule() {
    if (frameHandle !== null || !currentGrade || unavailable || video.paused) return;
    const onFrame = () => {
      frameHandle = null;
      draw();
      schedule();
    };
    frameHandle = hasNativeFrames() ? video.requestVideoFrameCallback(onFrame) : requestAnimationFrame(onFrame);
  }

  const redraw = () => { draw(); schedule(); };
  const frameEvents = ['loadeddata', 'seeked', 'playing'];
  function listenForFrames(player, method) {
    for (const event of frameEvents) player[method](event, redraw);
  }
  listenForFrames(video, 'addEventListener');
  const onContextLost = event => {
    event.preventDefault();
    canvas.hidden = true;
    unavailable = true;
    cancelFrame();
    if (currentGrade) onUnavailable();
  };
  const onContextRestored = () => {
    webgl = null;
    unavailable = false;
    needsUpload = true;
    redraw();
  };
  canvas.addEventListener('webglcontextlost', onContextLost);
  canvas.addEventListener('webglcontextrestored', onContextRestored);

  const setGrade = (grade, look) => {
    if (grade === currentGrade && look === currentLook) {
      redraw();
      return;
    }
    currentGrade = grade;
    currentLook = look;
    if (!grade) {
      canvas.hidden = true;
      cancelFrame();
      return;
    }
    needsUpload = true;
    redraw();
  };
  setGrade.setVideo = player => {
    if (player === video) return;
    cancelFrame();
    listenForFrames(video, 'removeEventListener');
    video = player;
    listenForFrames(video, 'addEventListener');
  };
  return setGrade;
}
