/* FUME - draggable edge of the installed game list (library and game pages) */
(function () {
    'use strict';

    const list = document.getElementById('gamelist');
    if (!list) return;

    // The width the CSS gives the column is the minimum; this is how far above it the owner pulled it.
    const KEY = 'fume.gamelistExtra';
    const MAX_EXTRA = 300;
    const clamp = (n) => Math.min(MAX_EXTRA, Math.max(0, n));
    const save = () => window.localStorage?.setItem(KEY, String(extra));
    const apply = () => list.style.setProperty('--gl-extra', extra + 'px');

    const saved = parseInt(window.localStorage?.getItem(KEY) ?? '', 10);
    let extra = Number.isFinite(saved) ? clamp(saved) : 0;
    apply();

    const grip = document.createElement('div');
    grip.className = 'fume-gl-resizer';
    grip.setAttribute('role', 'separator');
    grip.setAttribute('aria-orientation', 'vertical');
    grip.setAttribute('title', 'Drag to resize, double-click to reset');
    list.appendChild(grip);

    let drag = null;
    grip.addEventListener('pointerdown', (e) => {
        drag = { x: e.clientX, from: extra };
        grip.setPointerCapture?.(e.pointerId);
        grip.classList.add('dragging');
        e.preventDefault();
    });
    grip.addEventListener('pointermove', (e) => {
        if (!drag) return;
        extra = clamp(drag.from + e.clientX - drag.x);
        apply();
    });
    const release = () => {
        if (!drag) return;
        drag = null;
        grip.classList.remove('dragging');
        save();
    };
    grip.addEventListener('pointerup', release);
    grip.addEventListener('pointercancel', release);
    grip.addEventListener('dblclick', () => {
        extra = 0;
        apply();
        save();
    });
})();
