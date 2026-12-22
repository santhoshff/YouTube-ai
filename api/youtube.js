'use strict';
const { app } = require('../lib/app.js');
const { toVercel } = require('../lib/handler.js');
module.exports = toVercel(req => app().youtube(req));
