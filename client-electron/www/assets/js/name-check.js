/* FUME - warns when the local username already has an account on the server this PC is not signed in to */
(function () {
    'use strict';

    async function check() {
        const r = await (await fetch('/api/server_account.php?check=name')).json().catch(() => null);
        if (!r?.taken || window.sessionStorage.getItem('fume-name:' + r.url) || document.getElementById('name-warning')) return;
        const part = (tag, text, props) => Object.assign(document.createElement(tag), { textContent: text }, props);
        const box = part('div', '', { id: 'name-warning', className: 'fume-name-warning' });
        const dismiss = part('button', 'Dismiss', { type: 'button', className: 'fume-btn' });
        dismiss.addEventListener('click', () => {
            window.sessionStorage.setItem('fume-name:' + r.url, '1');
            box.remove();
        });
        box.append(
            part('p', 'This name already has an account on the server:'),
            part('strong', r.name),
            part('p', 'Sign in with it, or create your server account under another name.'),
            part('a', 'Server account', { href: '/?page=admin', className: 'fume-btn primary' }),
            dismiss,
        );
        document.body.append(box);
    }

    window.fumeCheckName = () => check().catch(() => {});
    window.fumeCheckName();
})();
