/* FUME - the tabs of the Settings page, and saving across them */
(function () {
    'use strict';

    const page = document.getElementById('fume-settings');
    const buttons = [...page.querySelectorAll('[data-tab]')];
    function open(tab) {
        page.dataset.active = tab;
        buttons.forEach((b) => b.classList.toggle('active', b.dataset.tab === tab));
        // A reload after saving comes back to the same tab.
        window.history.replaceState(null, '', '/?page=settings&tab=' + tab);
    }
    buttons.forEach((b) => b.addEventListener('click', () => open(b.dataset.tab)));

    // A field that fails validation in a hidden tab would block Save without a word. Only the first one counts,
    // and reportValidity() raises the event again: by then its tab is open.
    let handled = false;
    page.addEventListener('invalid', (e) => {
        if (handled) return;
        handled = true;
        setTimeout(() => { handled = false; });
        // Fields outside their form's element sit in a pane of their own.
        const pane = e.target.closest('[data-pane]').dataset.pane;
        if (pane === page.dataset.active) return;
        open(pane);
        setTimeout(() => e.target.reportValidity());
    }, true);

    // There are two forms, and either Save button saves what was changed in both.
    const dirty = new Set();
    const touched = (e) => {
        const form = e.target.form ?? e.target.closest('form');
        if (form) dirty.add(form.id);
    };
    page.addEventListener('input', touched);
    page.addEventListener('change', touched);
    // Some buttons fill in a field without an input event.
    page.addEventListener('click', (e) => {
        const button = e.target.closest('button');
        if (button && button.type !== 'submit' && !button.dataset.tab) touched({ target: button });
    });
    let reload = false;
    // Each form's handler reports here once it has saved.
    window.fumeSettingsSaved = (id) => {
        dirty.delete(id);
        if (id === 'profile-form') reload = true;
        const other = id === 'profile-form' ? 'settings-form' : 'profile-form';
        if (dirty.has(other)) document.getElementById(other).requestSubmit();
        else if (reload) setTimeout(() => window.location.reload(), 600);
    };

    open(page.dataset.active);
})();
