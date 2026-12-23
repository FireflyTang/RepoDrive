'use strict';
function assertWindowsRequest(_path, options) {
  if ((options.method || 'GET') !== 'GET') throw new Error('Windows 仅允许读取请求。');
}
module.exports = { assertWindowsRequest };
