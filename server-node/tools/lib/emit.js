'use strict';
// One stream for programs, one for people: with ndjson, stdout carries only JSON lines and text goes to stderr.
function createEmitter({ ndjson, out, err }) {
    return {
        line(type, fields = {}) {
            if (ndjson) out.write(`${JSON.stringify({ t: type, ...fields })}\n`);
        },
        text(msg) {
            (ndjson ? err : out).write(`${msg}\n`);
        },
    };
}

module.exports = { createEmitter };
