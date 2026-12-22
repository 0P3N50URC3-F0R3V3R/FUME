/* FUME - Updates card of the Settings page. */
(function () {
    'use strict';

    const checkBtn = document.getElementById('update-check');
    const installBtn = document.getElementById('update-install');
    const line = document.getElementById('update-status');
    if (!checkBtn || !installBtn || !line) return;

    let busy = false;

    async function call(path, method) {
        try {
            const r = await fetch(path, { method });
            return await r.json();
        } catch {
            return { success: false, error: 'Network error' };
        }
    }

    function show(text, ...extra) {
        line.replaceChildren(text, ...extra);
    }

    function render(s) {
        installBtn.style.display = 'none';
        if (!s.success) return show(s.error || 'Failed');
        if (s.install && s.install.state !== 'error') return progress(s.install);
        if (s.error) return show('Update check failed: ' + s.error);
        if (!s.checkedAt) return show('Not checked yet.');
        if (!s.available) return show('FUME is up to date.');
        show('Update available: ' + s.available.version + (s.available.prerelease ? ' (pre-release)' : ''));
        if (s.installable) return line.append(document.createElement('br'), s.installable);
        installBtn.style.display = '';
    }

    function progress(p) {
        installBtn.style.display = 'none';
        const text = {
            downloading: 'Downloading update... ' + p.pct + '%', verifying: 'Verifying the download...', staging: 'Unpacking the update...',
            applying: 'Restarting FUME to finish the update...',
        }[p.state];
        if (p.state === 'error') {
            busy = false;
            checkBtn.disabled = false;
            return show('Update failed: ' + p.error);
        }
        show(text);
    }

    checkBtn.addEventListener('click', async () => {
        checkBtn.disabled = true;
        show('Checking...');
        render(await call('/api/update_check.php', 'POST'));
        checkBtn.disabled = busy;
    });

    installBtn.addEventListener('click', async () => {
        busy = true;
        checkBtn.disabled = true;
        installBtn.style.display = 'none';
        show('Downloading update... 0%');
        const r = await call('/api/update_install.php', 'POST');
        if (!r.success) {
            busy = false;
            checkBtn.disabled = false;
            show('Update failed: ' + r.error);
        }
    });

    window.fume?.on('update', progress);
    call('/api/update_status.php', 'GET').then(render);
})();
