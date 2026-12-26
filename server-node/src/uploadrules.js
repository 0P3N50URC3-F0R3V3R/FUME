'use strict';
// What an admin's client refuses to upload. The paths are the client's: %VAR% and ?: (any drive) are expanded there.
const fs = require('fs');
const path = require('path');
const { saveSettings } = require('./config');

const KEY = 'upload_rules';
const MAX_ENTRIES = 500;
const MAX_LENGTH = 500;

const DEFAULTS = {
    // Blocked with everything inside.
    folders: [
        '%SystemRoot%', '%SystemDrive%\\Windows.old', '?:\\$Recycle.Bin', '?:\\System Volume Information', '?:\\Recovery', '?:\\Boot',
        '%ProgramData%\\Microsoft', '%APPDATA%\\Microsoft', '%LOCALAPPDATA%\\Microsoft',
        '%ProgramFiles%\\Common Files', '%ProgramFiles(x86)%\\Common Files',
    ],
    // Blocked only as the picked folder: games live further down.
    only: [
        '%ProgramFiles%', '%ProgramFiles(x86)%', '%ProgramData%', '%SystemDrive%\\Users', '%USERPROFILE%', '%APPDATA%', '%LOCALAPPDATA%',
    ],
    files: ['pagefile.sys', 'hiberfil.sys', 'swapfile.sys', 'NTUSER.DAT'],
};

// The cleaned list, or null when it is not one.
function cleanList(list) {
    if (!Array.isArray(list) || list.length > MAX_ENTRIES || !list.every((x) => typeof x === 'string' && x.length <= MAX_LENGTH)) return null;
    return list.map((x) => x.trim()).filter(Boolean);
}

function clean(body) {
    const rules = {};
    for (const key of Object.keys(DEFAULTS)) {
        rules[key] = cleanList(body?.[key]);
        if (!rules[key]) return null;
    }
    return rules;
}

function mountUploadRules(router, dataDir) {
    const stored = () => {
        try { return clean(JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8').replace(/^\uFEFF/, ''))[KEY]); } catch { return null; }
    };
    const reply = (res) => res.json({ success: true, ...(stored() ?? DEFAULTS) });
    router.get('/uploadrules', (req, res) => reply(res));
    router.put('/uploadrules', (req, res) => {
        const rules = req.body?.reset === true ? undefined : clean(req.body);
        if (rules === null) return res.status(400).json({ success: false, error: `Accepted: folders, only, files (lists of up to ${MAX_ENTRIES} lines), or reset` });
        saveSettings(dataDir, { [KEY]: rules });
        reply(res);
    });
}

module.exports = { mountUploadRules };
