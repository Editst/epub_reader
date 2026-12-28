'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { initialStorageMethods, initialUtilsKeys } = require('./helpers/test_bootstrap');

function findTestFiles(dir, out = []) {
  for (const file of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, file.name);
    if (file.isDirectory()) findTestFiles(fullPath, out);
    else if (file.name.endsWith('.test.js')) out.push(fullPath);
  }
  return out;
}

findTestFiles('test/suites').sort().forEach((filePath) => {
  require(path.resolve(filePath));
});

test.after(() => {
  for (const [name, fn] of Object.entries(initialStorageMethods)) {
    assert.equal(global.EpubStorage[name], fn, `全局 EpubStorage.${name} 在某测试套件中被篡改且未还原`);
  }
  for (const name of initialUtilsKeys) {
    assert.equal(typeof global.Utils[name], 'function', `全局 Utils.${name} 在某测试套件中被丢失或覆盖`);
  }
});
