/* FUME - depth inside cover art: colours move by different amounts under the pointer (driven by tilt.js).
   Cold and dark areas come forward, warm and bright ones sink. */
(function () {
    'use strict';

    const LUM = [0.299, 0.587, 0.114];
    const LIGHT = 0.45, CHROMA = 0.3, WARM = 0.25;
    const FAR = 0.05, NEAR = 0.75;
    const SHIFT = 0.05;      // of the cover's width, per unit of depth, with the pointer at an edge
    const PIVOT = 0.75;      // the depth that stays put
    const EASE = 0.18;
    const CELLS = 192;       // width of the depth map

    // Nearness of a colour, 0..1.
    window.fumeDepth = function (r, g, b) {
        const score = LIGHT * (r * LUM[0] + g * LUM[1] + b * LUM[2])
            + CHROMA * (Math.max(r, g, b) - Math.min(r, g, b))
            + WARM * Math.max(r - b, 0);
        const t = Math.min(1, Math.max(0, (score - FAR) / (NEAR - FAR)));
        return 1 - t * t * (3 - 2 * t);
    };

    // The part of the picture object-fit: cover shows, as drawImage's source rectangle.
    window.fumeCoverCrop = function (natW, natH, boxW, boxH) {
        const scale = Math.max(boxW / natW, boxH / natH);
        const w = boxW / scale, h = boxH / scale;
        return [(natW - w) / 2, (natH - h) / 2, w, h];
    };

    // One pass over rows then columns; `pick` folds the window of a cell.
    function filter(map, w, h, radius, pick) {
        let src = map;
        for (const [dx, dy] of [[1, 0], [0, 1]]) {
            const out = new Float32Array(src.length);
            for (let y = 0; y < h; y++) {
                for (let x = 0; x < w; x++) {
                    const near = [];
                    for (let k = -radius; k <= radius; k++) {
                        const cx = Math.min(w - 1, Math.max(0, x + k * dx));
                        const cy = Math.min(h - 1, Math.max(0, y + k * dy));
                        near.push(src[cy * w + cx]);
                    }
                    out[y * w + x] = pick(near);
                }
            }
            src = out;
        }
        return src;
    }

    const widest = values => Math.max(...values);
    const mean = values => values.reduce((a, b) => a + b, 0) / values.length;

    // Depth per cell, 0..255. Near areas are grown a little, so an object moves with its edge,
    // then blurred, so neighbouring pixels move together and none tear.
    window.fumeDepthMap = function (rgba, w, h) {
        let map = new Float32Array(w * h);
        for (let i = 0; i < map.length; i++) {
            map[i] = window.fumeDepth(rgba[i * 4] / 255, rgba[i * 4 + 1] / 255, rgba[i * 4 + 2] / 255);
        }
        map = filter(map, w, h, 1, widest);
        map = filter(map, w, h, 2, mean);
        map = filter(map, w, h, 1, mean);
        return Uint8Array.from(map, d => Math.round(d * 255));
    };

    // A hand-made depth picture: grey level 0..255 per cell, read inverted, black is near.
    window.fumeDepthFromImage = function (rgba, w, h) {
        const map = new Float32Array(w * h);
        for (let i = 0; i < map.length; i++) {
            map[i] = 1 - (rgba[i * 4] * LUM[0] + rgba[i * 4 + 1] * LUM[1] + rgba[i * 4 + 2] * LUM[2]) / 255;
        }
        return Uint8Array.from(filter(map, w, h, 1, mean), d => Math.round(d * 255));
    };

    const glsl = n => n.toFixed(4);

    const VERTEX = `#version 300 es
in vec2 corner;
out vec2 uv;
void main() {
    uv = vec2(corner.x + 1.0, 1.0 - corner.y) / 2.0;
    gl_Position = vec4(corner, 0.0, 1.0);
}`;

    const FRAGMENT = `#version 300 es
precision mediump float;
uniform sampler2D art;
uniform sampler2D depth;
uniform vec2 shift;
uniform vec2 margin;
in vec2 uv;
out vec4 color;
void main() {
    vec2 at = margin + uv * (1.0 - 2.0 * margin);
    vec2 p = at;
    for (int i = 0; i < 6; i++) p = mix(p, at + shift * (texture(depth, p).r - ${glsl(PIVOT)}), 0.6);
    color = texture(art, p);
}`;

    const reduced = document.body?.dataset.motion !== 'full' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const refused = new Set();
    const now = { x: 0, y: 0, s: 0 };
    const goal = { x: 0, y: 0, s: 0 };

    let canvas = null, gl = null, uniforms = null, textures = [];
    let wanted = null;   // { el, img, src } under the pointer
    let shown = null;    // { img, src } the canvas holds
    let running = false;
    let dead = false;
    let state = 'idle';

    const off = () => reduced || document.body.dataset.cover3d === 'off';

    function release() {
        canvas?.remove();
        textures.forEach(t => gl.deleteTexture(t));
        textures = [];
        shown = null;
        now.x = now.y = now.s = goal.s = 0;
    }

    function fail() {
        release();
        state = 'fallback';
    }

    function compile(type, source) {
        const shader = gl.createShader(type);
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
        return shader;
    }

    // One context for the whole page, made at the first hover.
    function start() {
        canvas = document.createElement('canvas');
        canvas.className = 'fume-tilt-img fume-parallax';
        canvas.setAttribute('aria-hidden', 'true');
        gl = canvas.getContext('webgl2', { antialias: false });
        if (!gl) throw new Error('no WebGL2');
        canvas.addEventListener('webglcontextlost', () => { dead = true; fail(); });
        const program = gl.createProgram();
        gl.attachShader(program, compile(gl.VERTEX_SHADER, VERTEX));
        gl.attachShader(program, compile(gl.FRAGMENT_SHADER, FRAGMENT));
        gl.linkProgram(program);
        if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(program));
        gl.useProgram(program);
        gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
        const corner = gl.getAttribLocation(program, 'corner');
        gl.enableVertexAttribArray(corner);
        gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
        gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        uniforms = Object.fromEntries(['depth', 'shift', 'margin'].map(n => [n, gl.getUniformLocation(program, n)]));
        gl.uniform1i(uniforms.depth, 1);
    }

    function upload(unit, ...image) {
        const texture = gl.createTexture();
        textures.push(texture);
        gl.activeTexture(gl.TEXTURE0 + unit);
        gl.bindTexture(gl.TEXTURE_2D, texture);
        gl.texImage2D(gl.TEXTURE_2D, 0, ...image);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    }

    function show(source, depthImage) {
        release();
        const frame = wanted.img.parentNode;
        if (!frame.clientWidth || !frame.clientHeight) return;
        try {
            if (!gl) start();
            // Above the layout size: the hovered cover is drawn scaled up.
            const ratio = Math.min((window.devicePixelRatio || 1) * 1.12, 1024 / Math.max(frame.clientWidth, frame.clientHeight));
            const w = Math.round(frame.clientWidth * ratio);
            const h = Math.round(frame.clientHeight * ratio);
            const stage = document.createElement('canvas');
            stage.width = w;
            stage.height = h;
            const flat = stage.getContext('2d');
            flat.imageSmoothingQuality = 'high';
            flat.drawImage(source, ...window.fumeCoverCrop(source.naturalWidth, source.naturalHeight, w, h), 0, 0, w, h);
            canvas.width = w;
            canvas.height = h;
            gl.viewport(0, 0, w, h);
            upload(0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, stage);
            const rows = Math.max(1, Math.round(CELLS * h / w));
            const small = document.createElement('canvas');
            small.width = CELLS;
            small.height = rows;
            const cells = small.getContext('2d', { willReadFrequently: true });
            cells.imageSmoothingQuality = 'high';
            let map = null;
            if (depthImage) {
                // Pixels the server did not allow to be read: the colours decide instead.
                try {
                    cells.drawImage(depthImage, ...window.fumeCoverCrop(depthImage.naturalWidth, depthImage.naturalHeight, CELLS, rows), 0, 0, CELLS, rows);
                    map = window.fumeDepthFromImage(cells.getImageData(0, 0, CELLS, rows).data, CELLS, rows);
                } catch {
                    cells.clearRect(0, 0, CELLS, rows);
                }
            }
            if (!map) {
                cells.drawImage(stage, 0, 0, CELLS, rows);
                map = window.fumeDepthMap(cells.getImageData(0, 0, CELLS, rows).data, CELLS, rows);
            }
            upload(1, gl.R8, CELLS, rows, 0, gl.RED, gl.UNSIGNED_BYTE, map);
        } catch {
            // A start that failed will fail again; refused pixels concern this picture only.
            if (!uniforms) dead = true;
            refused.add(wanted.src);
            fail();
            return;
        }
        goal.s = 1;
        shown = { img: wanted.img, src: wanted.src };
        state = 'active';
        draw();
        frame.appendChild(canvas);
        run();
    }

    function draw() {
        const aspect = canvas.width / canvas.height;
        // The same fraction on both axes, or the picture would stretch.
        const margin = SHIFT * PIVOT * now.s * Math.max(1, aspect);
        gl.uniform2f(uniforms.shift, SHIFT * now.x * now.s, SHIFT * now.y * now.s * aspect);
        gl.uniform2f(uniforms.margin, margin, margin);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
    }

    function step() {
        running = false;
        if (!shown) return;
        if (!canvas.isConnected) return release();
        for (const k of ['x', 'y', 's']) now[k] += (goal[k] - now[k]) * EASE;
        const settled = ['x', 'y', 's'].every(k => Math.abs(goal[k] - now[k]) < 0.005);
        if (settled && goal.s === 0) {
            release();
            state = 'idle';
            return;
        }
        if (settled) Object.assign(now, goal);
        draw();
        if (!settled) run();
    }

    function run() {
        if (running) return;
        running = true;
        requestAnimationFrame(step);
    }

    function sameOrigin(src) {
        const url = new URL(src, location.href);
        return url.protocol === 'data:' || (url.protocol === location.protocol && url.host === location.host);
    }

    function move(el, t) {
        if (off()) return;
        const img = el.querySelector('img.fume-tilt-img');
        if (!img || !img.complete || !img.naturalWidth) return;
        const src = img.currentSrc || img.src;
        if (dead || refused.has(src)) {
            wanted = null;
            return fail();
        }
        goal.x = t.mx / 50 - 1;
        goal.y = t.my / 50 - 1;
        const mine = { el, img, src };
        // Back before it eased out: carry on from where it is.
        if (shown?.img === img && shown.src === src) {
            wanted = mine;
            goal.s = 1;
            return run();
        }
        if (wanted?.img === img && wanted.src === src) return;
        release();
        state = 'idle';
        wanted = mine;
        // The optional hand-made depth picture is fetched first; without it the colours decide.
        const withDepth = (go) => {
            // Installed games may have no cached one (made after the install); the server list still knows it.
            const appid = el.closest?.('[data-appid]')?.dataset.appid;
            const depthSrc = img.getAttribute?.('data-depth') || window.fumeStoreCache?.find(g => g.appid === appid)?.depth_url;
            if (!depthSrc) return go(null);
            const depth = new Image();
            if (!sameOrigin(depthSrc)) depth.crossOrigin = 'anonymous';
            depth.onload = () => { if (wanted === mine) go(depth); };
            depth.onerror = () => { if (wanted === mine) go(null); };
            depth.src = depthSrc;
        };
        if (sameOrigin(src)) return withDepth((depth) => show(img, depth));
        // A second request: crossOrigin on the visible image would blank it if the server refused.
        const copy = new Image();
        copy.crossOrigin = 'anonymous';
        copy.onload = () => { if (wanted === mine) withDepth((depth) => show(copy, depth)); };
        copy.onerror = () => {
            refused.add(src);
            if (wanted === mine) fail();
        };
        copy.src = src;
    }

    function leave(el) {
        if (wanted?.el !== el) return;
        wanted = null;
        goal.x = goal.y = goal.s = 0;
        if (shown) run();
    }

    window.fumeCover3d = {
        move,
        leave,
        get state() { return off() ? 'off' : state; },
    };
})();
