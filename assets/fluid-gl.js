// GPU-жидкость мастерской: перенос краски и скорости на WebGL2.
// Основа — Stable Fluids (Jos Stam) в той же схеме, что в
// https://github.com/loicmagne/webgl2_fluidsim (MIT, (c) 2023 Loïc Magne):
// адвекция, диффузия Якоби, дивергенция, давление, вычитание градиента.
// Отличия: внешняя сила (наклон холста), цвет краски в dye и альфа для наложения на основу.
(function (global) {
    'use strict';

    const BASE_VS = `#version 300 es
    in vec2 a_position;
    out vec2 v_position;
    void main() {
      v_position = a_position * 0.5 + 0.5;
      gl_Position = vec4(a_position, 0, 1);
    }`;

    const NEIGHBORS = `
    struct Neighbors { vec4 l; vec4 r; vec4 t; vec4 b; vec4 c; };
    Neighbors tex_neighbors(sampler2D tex, ivec2 pos) {
      vec4 b = texelFetch(tex, pos - ivec2(0, 1), 0);
      vec4 t = texelFetch(tex, pos + ivec2(0, 1), 0);
      vec4 l = texelFetch(tex, pos - ivec2(1, 0), 0);
      vec4 r = texelFetch(tex, pos + ivec2(1, 0), 0);
      vec4 c = texelFetch(tex, pos, 0);
      return Neighbors(l, r, t, b, c);
    }`;

    const ADVECTION_FS = `#version 300 es
    precision highp float;
    uniform sampler2D u_v;
    uniform sampler2D u_x;
    uniform float u_dt;
    uniform float u_dissipation;
    uniform vec2 u_force;
    uniform vec2 u_gravity;
    out vec4 res;
    vec4 bilerp(sampler2D tex, vec2 x_norm, vec2 size) {
      vec2 x = x_norm * size - 0.5;
      vec2 fx = fract(x);
      ivec2 ix = ivec2(floor(x));
      vec4 x00 = texelFetch(tex, ix + ivec2(0,0), 0);
      vec4 x01 = texelFetch(tex, ix + ivec2(0,1), 0);
      vec4 x10 = texelFetch(tex, ix + ivec2(1,0), 0);
      vec4 x11 = texelFetch(tex, ix + ivec2(1,1), 0);
      return mix(mix(x00, x10, fx.x), mix(x01, x11, fx.x), fx.y);
    }
    void main() {
      vec2 size_v = vec2(textureSize(u_v, 0));
      vec2 size_x = vec2(textureSize(u_x, 0));
      vec2 aspect_ratio = vec2(size_x.x / size_x.y, 1.0);
      vec2 normalized_pos = gl_FragCoord.xy / size_x;
      vec2 prev = normalized_pos - u_dt * (bilerp(u_v, normalized_pos, size_v).xy + u_gravity) / aspect_ratio;
      res = u_dissipation * bilerp(u_x, prev, size_x) + vec4(u_force * u_dt, 0.0, 0.0);
    }`;

    const JACOBI_FS = `#version 300 es
    precision highp float;
    uniform sampler2D u_x;
    uniform sampler2D u_b;
    uniform float u_alpha;
    uniform float u_beta;
    out vec4 res;
    ${NEIGHBORS}
    void main() {
      ivec2 pos = ivec2(gl_FragCoord.xy);
      Neighbors n = tex_neighbors(u_x, pos);
      vec4 b = texelFetch(u_b, pos, 0);
      res = (n.b + n.t + n.l + n.r + u_alpha * b) / u_beta;
    }`;

    const GRAD_FS = `#version 300 es
    precision highp float;
    uniform sampler2D u_v;
    uniform sampler2D u_p;
    out vec4 res;
    ${NEIGHBORS}
    void main() {
      ivec2 pos = ivec2(gl_FragCoord.xy);
      Neighbors n = tex_neighbors(u_p, pos);
      vec4 grad = vec4(n.r.x - n.l.x, n.t.x - n.b.x, 0, 0) / 2.;
      res = texelFetch(u_v, pos, 0) - grad;
    }`;

    const DIV_FS = `#version 300 es
    precision highp float;
    uniform sampler2D u_x;
    out vec4 res;
    ${NEIGHBORS}
    void main() {
      ivec2 pos = ivec2(gl_FragCoord.xy);
      Neighbors n = tex_neighbors(u_x, pos);
      res = vec4((n.r.x - n.l.x + n.t.y - n.b.y) / 2., 0, 0, 1);
    }`;

    const BOUNDARY_FS = `#version 300 es
    precision highp float;
    in vec2 v_position;
    uniform sampler2D u_x;
    uniform vec2 u_res;
    uniform float u_alpha;
    out vec4 res;
    void main() {
      vec2 dir = vec2(0, 0);
      dir += vec2(lessThan(v_position, u_res));
      dir -= vec2(greaterThan(v_position, vec2(1.0) - u_res));
      float coef = length(dir) > 0.0 ? u_alpha : 1.0;
      res = coef * texture(u_x, v_position + dir * u_res);
    }`;

    const DISPLAY_FS = `#version 300 es
    precision highp float;
    in vec2 v_position;
    uniform sampler2D u_x;
    uniform float u_alpha;
    out vec4 res;
    void main() {
      vec4 c = texture(u_x, v_position);
      vec3 col = clamp(c.rgb, 0.0, 1.0);
      float m = max(col.r, max(col.g, col.b));
      float a = smoothstep(0.10, 0.28, m);
      res = vec4(col, a * u_alpha);
    }`;

    const SPLAT_FS = `#version 300 es
    precision highp float;
    in vec2 v_position;
    uniform sampler2D u_x;
    uniform vec2 u_point;
    uniform vec4 u_value;
    uniform float u_radius;
    uniform float u_ratio;
    out vec4 res;
    void main() {
      vec4 init = texture(u_x, v_position);
      vec2 v = v_position - u_point;
      v.x *= u_ratio;
      res = init + exp(-dot(v, v) / u_radius) * u_value;
    }`;

    const SIM = 128;

    function compile(gl, type, src) {
        const sh = gl.createShader(type);
        gl.shaderSource(sh, src);
        gl.compileShader(sh);
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
            console.error('shader', gl.getShaderInfoLog(sh));
            return null;
        }
        return sh;
    }

    function makeProgram(gl, fsSrc) {
        const p = gl.createProgram();
        gl.attachShader(p, compile(gl, gl.VERTEX_SHADER, BASE_VS));
        gl.attachShader(p, compile(gl, gl.FRAGMENT_SHADER, fsSrc));
        gl.bindAttribLocation(p, 0, 'a_position');
        gl.linkProgram(p);
        if (!gl.getProgramParameter(p, gl.LINK_STATUS)) {
            console.error('program', gl.getProgramInfoLog(p));
            return null;
        }
        const uniforms = {};
        const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
        for (let i = 0; i < n; i++) {
            const info = gl.getActiveUniform(p, i);
            uniforms[info.name] = gl.getUniformLocation(p, info.name);
        }
        return { program: p, uniforms };
    }

    class FluidGL {
        constructor(canvas) {
            this.canvas = canvas;
            this.gl = canvas.getContext('webgl2', { alpha: true, premultipliedAlpha: false, preserveDrawingBuffer: true });
            this.ok = false;
            if (!this.gl) return;
            const gl = this.gl;
            if (!gl.getExtension('EXT_color_buffer_float')) return;

            this.NU = 1.0;
            this.PRESSURE = 0.5;
            this.VELOCITY_DISSIPATION = 0.99;
            this.DYE_DISSIPATION = 0.9995;
            this.SPLAT_FORCE = 20;
            this.RADIUS = 0.01;

            this.vao = gl.createVertexArray();
            gl.bindVertexArray(this.vao);
            const buf = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, buf);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, 1, 1, -1, -1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
            gl.enableVertexAttribArray(0);
            gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

            this.p = {
                advect: makeProgram(gl, ADVECTION_FS),
                jacobi: makeProgram(gl, JACOBI_FS),
                grad: makeProgram(gl, GRAD_FS),
                div: makeProgram(gl, DIV_FS),
                boundary: makeProgram(gl, BOUNDARY_FS),
                display: makeProgram(gl, DISPLAY_FS),
                splat: makeProgram(gl, SPLAT_FS),
            };
            for (const k in this.p) if (!this.p[k]) return;
            this.ok = true;
            this.simW = 0;
            this.simH = 0;
        }

        _fbo(w, h, internal, format, filter) {
            const gl = this.gl;
            const tex = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, gl.FLOAT, null);
            const fb = gl.createFramebuffer();
            gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
            gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
            return {
                tex, fb, w, h,
                bind: () => { gl.bindFramebuffer(gl.FRAMEBUFFER, fb); gl.viewport(0, 0, w, h); },
                bindTex: i => { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, tex); return i; },
            };
        }

        _pair(w, h, internal, format) {
            return {
                read: this._fbo(w, h, internal, format, this.gl.NEAREST),
                write: this._fbo(w, h, internal, format, this.gl.NEAREST),
                swap() { const t = this.read; this.read = this.write; this.write = t; },
            };
        }

        resize(w, h) {
            if (!this.ok) return;
            const gl = this.gl;
            w = Math.max(2, Math.round(w));
            h = Math.max(2, Math.round(h));
            if (this.canvas.width === w && this.canvas.height === h && this.simW) return;
            this.canvas.width = w;
            this.canvas.height = h;
            const aspect = w / h;
            this.simW = aspect >= 1 ? SIM : Math.round(SIM * aspect);
            this.simH = aspect >= 1 ? Math.round(SIM / aspect) : SIM;
            this.dyeW = w;
            this.dyeH = h;
            this.velocity = this._pair(this.simW, this.simH, gl.RG32F, gl.RG);
            this.pressure = this._pair(this.simW, this.simH, gl.R32F, gl.RED);
            this.tmp1 = this._fbo(this.simW, this.simH, gl.R32F, gl.RED, gl.NEAREST);
            this.dye = this._pair(this.dyeW, this.dyeH, gl.RGBA32F, gl.RGBA);
        }

        _draw(fbo, blend = false) {
            const gl = this.gl;
            if (blend) gl.enable(gl.BLEND); else gl.disable(gl.BLEND);
            gl.bindVertexArray(this.vao);
            if (fbo) fbo.bind();
            gl.drawArrays(gl.TRIANGLES, 0, 6);
        }

        _boundary(pair, alpha) {
            const gl = this.gl, p = this.p.boundary;
            gl.useProgram(p.program);
            gl.uniform2f(p.uniforms.u_res, 1 / this.simW, 1 / this.simH);
            gl.uniform1i(p.uniforms.u_x, pair.read.bindTex(0));
            gl.uniform1f(p.uniforms.u_alpha, alpha);
            this._draw(pair.write);
            pair.swap();
        }

        // dt в секундах, force — ускорение от наклона (x вправо, y вверх, в единицах поля скорости).
        // dt в секундах; gravity — наклон холста (x вправо, y вверх), force — завихрение скорости.
        step(dt, forceX = 0, forceY = 0, gravityX = 0, gravityY = 0) {
            if (!this.ok) return;
            const gl = this.gl;
            dt = Math.min(0.05, Math.max(0.001, dt || 0.016));
            this.gravityX = gravityX; this.gravityY = gravityY;
            const A = this.p.advect;

            this._boundary(this.velocity, -1);
            gl.useProgram(A.program);
            gl.uniform1i(A.uniforms.u_v, 0);
            gl.uniform1i(A.uniforms.u_x, this.velocity.read.bindTex(0));
            gl.uniform1f(A.uniforms.u_dt, dt);
            gl.uniform1f(A.uniforms.u_dissipation, this.VELOCITY_DISSIPATION);
            gl.uniform2f(A.uniforms.u_force, forceX, forceY);
            gl.uniform2f(A.uniforms.u_gravity, 0, 0);
            this._draw(this.velocity.write);
            this.velocity.swap();

            this._boundary(this.dye, 0);
            gl.useProgram(A.program);
            gl.uniform1i(A.uniforms.u_v, this.velocity.read.bindTex(0));
            gl.uniform1i(A.uniforms.u_x, this.dye.read.bindTex(1));
            gl.uniform1f(A.uniforms.u_dt, dt);
            gl.uniform1f(A.uniforms.u_dissipation, this.DYE_DISSIPATION);
            gl.uniform2f(A.uniforms.u_force, 0, 0);
            gl.uniform2f(A.uniforms.u_gravity, this.gravityX || 0, this.gravityY || 0);
            this._draw(this.dye.write);
            this.dye.swap();

            // вязкость
            this._boundary(this.velocity, -1);
            const J = this.p.jacobi;
            gl.useProgram(J.program);
            const factor = 1 / (this.NU * dt);
            gl.uniform1f(J.uniforms.u_alpha, factor);
            gl.uniform1f(J.uniforms.u_beta, factor + 4);
            for (let i = 0; i < 20; i++) {
                gl.uniform1i(J.uniforms.u_x, this.velocity.read.bindTex(0));
                gl.uniform1i(J.uniforms.u_b, this.velocity.read.bindTex(0));
                this._draw(this.velocity.write);
                this.velocity.swap();
            }

            // дивергенция и давление
            this._boundary(this.velocity, -1);
            const D = this.p.div;
            gl.useProgram(D.program);
            gl.uniform1i(D.uniforms.u_x, this.velocity.read.bindTex(0));
            this._draw(this.tmp1);

            gl.useProgram(J.program);
            gl.uniform1f(J.uniforms.u_alpha, -1);
            gl.uniform1f(J.uniforms.u_beta, 4);
            for (let i = 0; i < 50; i++) {
                this._boundary(this.pressure, 1);
                gl.uniform1i(J.uniforms.u_b, this.tmp1.bindTex(0));
                gl.uniform1i(J.uniforms.u_x, this.pressure.read.bindTex(1));
                this._draw(this.pressure.write);
                this.pressure.swap();
            }

            this._boundary(this.velocity, -1);
            this._boundary(this.pressure, 1);
            const G = this.p.grad;
            gl.useProgram(G.program);
            gl.uniform1i(G.uniforms.u_p, this.pressure.read.bindTex(0));
            gl.uniform1i(G.uniforms.u_v, this.velocity.read.bindTex(1));
            this._draw(this.velocity.write);
            this.velocity.swap();
        }

        // Капля: x,y в 0..1 (y снизу вверх), r — радиус (в долях меньшей стороны), color — 0..1, vel — сдвиг.
        splat(x, y, r, color, vx = 0, vy = 0) {
            if (!this.ok) return;
            const gl = this.gl, S = this.p.splat, aspect = this.canvas.width / this.canvas.height;
            gl.useProgram(S.program);
            gl.uniform2f(S.uniforms.u_point, x, y);
            gl.uniform1f(S.uniforms.u_radius, Math.max(0.00002, r * r));
            gl.uniform1f(S.uniforms.u_ratio, aspect);

            gl.uniform1i(S.uniforms.u_x, this.velocity.read.bindTex(0));
            gl.uniform4f(S.uniforms.u_value, vx * this.SPLAT_FORCE * aspect, vy * this.SPLAT_FORCE, 0, 0);
            this._draw(this.velocity.write);
            this.velocity.swap();

            gl.uniform1i(S.uniforms.u_x, this.dye.read.bindTex(0));
            gl.uniform4f(S.uniforms.u_value, color[0], color[1], color[2], 0);
            this._draw(this.dye.write);
            this.dye.swap();
        }

        render() {
            if (!this.ok) return;
            const gl = this.gl, p = this.p.display;
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
            gl.viewport(0, 0, this.canvas.width, this.canvas.height);
            gl.clearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
            gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
            gl.useProgram(p.program);
            gl.uniform1i(p.uniforms.u_x, this.dye.read.bindTex(0));
            gl.uniform1f(p.uniforms.u_alpha, 1);
            this._draw(null, true);
        }

        clear() {
            if (!this.ok || !this.dye) return;
            const gl = this.gl;
            for (const f of [this.velocity.read, this.velocity.write, this.dye.read, this.dye.write, this.pressure.read, this.pressure.write, this.tmp1]) {
                gl.bindFramebuffer(gl.FRAMEBUFFER, f.fb);
                gl.viewport(0, 0, f.w, f.h);
                gl.clearColor(0, 0, 0, 0);
                gl.clear(gl.COLOR_BUFFER_BIT);
            }
            gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        }
    }

    global.FluidGL = FluidGL;
})(window);




