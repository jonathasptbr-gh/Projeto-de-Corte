'use strict';
// Carrega um módulo do app (IIFE que exporta em window.X) no Node.
const fs = require('fs'), path = require('path');
module.exports = function load(file, name, extra) {
  const src = fs.readFileSync(path.join(__dirname, '..', 'js', file), 'utf8');
  return new Function('window', src + '\n;return window.' + name + ';')(extra || {});
};
