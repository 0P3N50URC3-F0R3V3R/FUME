/* FUME - 3D tilt for .fume-tilt elements */
(function () {
    'use strict';

    const VARS = ['--rx', '--ry', '--mx', '--my', '--sx', '--sy'];

    window.fumeTilt = function (rect, x, y) {
        if (!rect.width || !rect.height) return { rx: 0, ry: 0, mx: 50, my: 50 };
        const clamp = v => Math.min(1, Math.max(0, v));
        const px = clamp((x - rect.left) / rect.width);
        const py = clamp((y - rect.top) / rect.height);
        return { rx: (0.5 - py) * 20, ry: (px - 0.5) * 20, mx: px * 100, my: py * 100 };
    };

    if (document.body?.dataset.motion !== 'full' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;

    let current = null;
    let rect = null;

    function reset() {
        if (!current) return;
        window.fumeCover3d?.leave(current);
        current.classList.remove('is-tilting');
        VARS.forEach(v => current.style.removeProperty(v));
        current = rect = null;
    }

    // Measured flat: the tilted box is not the card's footprint, and angles taken from it feed back.
    function measure(el) {
        el.style.transition = 'none';
        el.style.transform = 'none';
        const flat = el.getBoundingClientRect();
        el.style.transform = '';
        // Flush, or restoring the transition would animate from flat.
        el.getBoundingClientRect();
        el.style.transition = '';
        return flat;
    }

    // A tilted corner rotates away from under the pointer, which then hits an ancestor of the card.
    function stillOver(target, e) {
        if (!current || !target.contains(current)) return false;
        rect ??= measure(current);
        return e.clientX >= rect.left && e.clientX <= rect.left + rect.width
            && e.clientY >= rect.top && e.clientY <= rect.top + rect.height;
    }

    // Delegated, so cards rendered later tilt too.
    document.addEventListener('pointermove', e => {
        let el = e.target.closest?.('.fume-tilt');
        if (el !== current && stillOver(e.target, e)) el = current;
        if (el !== current) reset();
        if (!el) return;
        current = el;
        rect ??= measure(el);
        const t = window.fumeTilt(rect, e.clientX, e.clientY);
        el.classList.add('is-tilting');
        // --sx/--sy: the image shift in px, since calc() cannot turn degrees into lengths.
        [t.rx + 'deg', t.ry + 'deg', t.mx + '%', t.my + '%', t.ry * -0.5 + 'px', t.rx * 0.5 + 'px']
            .forEach((value, i) => el.style.setProperty(VARS[i], value));
        window.fumeCover3d?.move(el, t);
    });

    document.addEventListener('pointerout', e => {
        const to = e.relatedTarget;
        if (to && (current?.contains(to) || stillOver(to, e))) return;
        reset();
    });

    document.addEventListener('scroll', () => { rect = null; }, true);
})();
