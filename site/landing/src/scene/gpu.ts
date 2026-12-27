export const screenVertex = `#version 300 es
out vec2 vUV;
void main() {
  vUV = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(2. * vUV - 1., 0., 1.);
}`

export function program(gl: WebGL2RenderingContext, fs: string, vs = screenVertex) {
  const handle = gl.createProgram()!
  for (const [type, source] of [
    [gl.VERTEX_SHADER, vs],
    [gl.FRAGMENT_SHADER, fs],
  ] as const) {
    const shader = gl.createShader(type)!
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(shader) || 'Shader failed to compile')
    }
    gl.attachShader(handle, shader)
    gl.deleteShader(shader)
  }
  gl.linkProgram(handle)
  if (!gl.getProgramParameter(handle, gl.LINK_STATUS)) {
    throw new Error(gl.getProgramInfoLog(handle) || 'Shader link failed')
  }
  const locations = new Map<string, WebGLUniformLocation | null>()
  const loc = (name: string) => {
    if (!locations.has(name)) locations.set(name, gl.getUniformLocation(handle, name))
    return locations.get(name)!
  }
  return {
    handle,
    use: () => gl.useProgram(handle),
    sampler: (name: string, n: number) => gl.uniform1i(loc(name), n),
    vec1: (name: string, x: number) => gl.uniform1f(loc(name), x),
    vec2: (name: string, x: number, y: number) => gl.uniform2f(loc(name), x, y),
    vec3: (name: string, x: number, y: number, z: number) => gl.uniform3f(loc(name), x, y, z),
    vec4: (name: string, x: number, y: number, z: number, w: number) => gl.uniform4f(loc(name), x, y, z, w),
  }
}

export function texture(gl: WebGL2RenderingContext, unit: number, wrapX = false, wrapY = false) {
  const handle = gl.createTexture()!
  gl.activeTexture(gl.TEXTURE0 + unit)
  gl.bindTexture(gl.TEXTURE_2D, handle)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrapX ? gl.REPEAT : gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrapY ? gl.REPEAT : gl.CLAMP_TO_EDGE)
  return handle
}

export function seeded(state: number) {
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0
    return state / 4294967296
  }
}

/** Pairs of adjacent Z slices in one texel. Trilinear lattice noise costs one read. */
export function noiseTable(gl: WebGL2RenderingContext, unit: number) {
  const field = new Uint8Array(256 * 256 * 4)
  const random = seeded(0x41505349)
  for (let j = 0; j < field.length; j++) field[j] = random() * 256
  for (let y = 0; y < 256; y++) {
    for (let x = 0; x < 256; x++) {
      const i = (x + y * 256) * 4
      field[i + 1] = field[(((x + 37) & 255) + ((y + 17) & 255) * 256) * 4]
    }
  }
  const id = texture(gl, unit, true, true)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 256, 256, 0, gl.RGBA, gl.UNSIGNED_BYTE, field)
  gl.generateMipmap(gl.TEXTURE_2D)
  return id
}

export function bake(
  gl: WebGL2RenderingContext,
  unit: number,
  shader: string,
  width: number,
  height: number,
) {
  const draw = program(gl, shader)
  const frame = gl.createFramebuffer()
  const id = texture(gl, unit, true)
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null)
  gl.bindFramebuffer(gl.FRAMEBUFFER, frame)
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, id, 0)
  if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE)
    throw Error('Incomplete render texture')
  draw.use()
  draw.sampler('uLattice', 0)
  draw.sampler('uCity', 1)
  gl.viewport(0, 0, width, height)
  gl.drawArrays(gl.TRIANGLES, 0, 3)
  gl.bindFramebuffer(gl.FRAMEBUFFER, null)
  gl.generateMipmap(gl.TEXTURE_2D)
  gl.deleteFramebuffer(frame)
  gl.deleteProgram(draw.handle)
  return id
}
