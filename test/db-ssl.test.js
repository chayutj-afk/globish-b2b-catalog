const test = require('node:test');
const assert = require('node:assert');
const { _strictSsl } = require('../lib/db');

test('database URL: sslmode pinned to verify-full, other params and plain URLs untouched', () => {
  assert.strictEqual(_strictSsl('postgres://u:p@ep-a.neon.tech/db?sslmode=require&channel_binding=require'), 'postgres://u:p@ep-a.neon.tech/db?sslmode=verify-full&channel_binding=require');
  assert.strictEqual(_strictSsl('postgres://h/db?x=1&sslmode=prefer'), 'postgres://h/db?x=1&sslmode=verify-full');
  assert.strictEqual(_strictSsl('postgres://h/db?sslmode=verify-full'), 'postgres://h/db?sslmode=verify-full');
  assert.strictEqual(_strictSsl('postgres://h/db'), 'postgres://h/db');
  assert.strictEqual(_strictSsl(undefined), '');
});
