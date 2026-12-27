'use strict';

// Appids whose folder is being deleted. The delete runs beside everything else, so nothing may write into
// the folder or start from it meanwhile.
module.exports = new Set();
