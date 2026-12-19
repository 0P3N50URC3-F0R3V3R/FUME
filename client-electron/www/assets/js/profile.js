/* FUME - the bio editor on the profile page */
(function () {
    'use strict';

    const area = document.querySelector('textarea[name="custom_note"]');
    if (!area) return;

    const el = (tag, props, ...children) => {
        const e = Object.assign(document.createElement(tag), props);
        e.append(...children);
        return e;
    };
    const button = (label, onclick, className = '') => el('button', { type: 'button', className: 'fume-btn ' + className, textContent: label, onclick });
    const input = (name, value) => el('input', { className: 'fume-input', name, value });

    const bio = window.fumeDescription.editor({ el, button, input }, area.value);
    area.hidden = true;
    area.after(bio.node);
    // Capture: runs before the form's own handler reads the fields.
    area.form.addEventListener('submit', () => { area.value = bio.value; }, true);
})();
