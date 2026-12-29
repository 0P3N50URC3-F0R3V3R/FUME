/* FUME - the Console page of both clients. The commands run in the client itself; this page only shows them. */
(function () {
    'use strict';

    const out = document.getElementById('console-out');
    const inp = document.getElementById('console-in');
    let cursor = 0;
    let view = null;
    let history = [];
    let back = 0; // how many commands up from the line being typed
    let draft = '';
    let queue = Promise.resolve();

    const send = body => fetch('/api/console.php', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

    async function pull() {
        const first = view === null;
        const j = await (await fetch('/api/console.php?since=' + cursor)).json();
        if (!j.success) return;
        // Cleared, or another user's console: what is on screen goes. On the first load it is only the greeting.
        if (!first && j.view !== view) out.innerHTML = '';
        view = j.view;
        history = j.history || [];
        for (const line of j.lines) {
            const el = document.createElement('div');
            el.className = 'line-' + line.cls;
            el.textContent = line.text;
            out.appendChild(el);
            cursor = line.id;
        }
        if (j.lines.length) out.scrollTop = out.scrollHeight;
    }
    // One request at a time, or a line would be shown twice.
    const refresh = () => (queue = queue.then(pull).catch(() => {}));

    document.getElementById('console-clear').addEventListener('click', async () => {
        out.innerHTML = '';
        await send({ action: 'clear' });
        await refresh();
    });
    function recall(step) {
        const to = Math.max(0, Math.min(history.length, back + step));
        if (to === back) return;
        if (back === 0) draft = inp.value;
        back = to;
        inp.value = back ? history[history.length - back] : draft;
    }
    inp.addEventListener('keydown', async e => {
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault();
            recall(e.key === 'ArrowUp' ? 1 : -1);
            return;
        }
        if (e.key !== 'Enter') return;
        const line = inp.value;
        inp.value = '';
        back = 0;
        await send({ line });
        await refresh();
    });

    refresh();
    const timer = setInterval(refresh, 500);
    window.addEventListener('pagehide', () => clearInterval(timer));
    window.addEventListener('pageshow', e => { if (e.persisted) window.location.reload(); });
})();
