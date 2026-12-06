import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateLoginInput,
  validateNoteInput,
  validateRegisterInput,
  validateTaskInput,
  validateWorkspaceInput,
} from './validation';

test('validateLoginInput rejects empty and malformed credentials', () => {
  const empty = validateLoginInput('', '');
  assert.equal(empty.valid, false);
  assert.ok(empty.errors.email);
  assert.ok(empty.errors.password);

  const badEmail = validateLoginInput('not-an-email', 'secret123');
  assert.equal(badEmail.valid, false);
  assert.ok(badEmail.errors.email);

  const shortPass = validateLoginInput('alex@continuum.demo', '123');
  assert.equal(shortPass.valid, false);
  assert.ok(shortPass.errors.password);

  const valid = validateLoginInput('alex@continuum.demo', 'demo1234');
  assert.equal(valid.valid, true);
  assert.deepEqual(valid.errors, {});
});

test('validateRegisterInput enforces matching passwords and required fields', () => {
  const mismatch = validateRegisterInput({
    fullName: 'Alex Chen',
    email: 'alex@northstar.io',
    organization: 'Northstar',
    password: 'password123',
    confirmPassword: 'password456',
  });
  assert.equal(mismatch.valid, false);
  assert.ok(mismatch.errors.confirmPassword);

  const ok = validateRegisterInput({
    fullName: 'Alex Chen',
    email: 'alex@northstar.io',
    organization: 'Northstar',
    password: 'password123',
    confirmPassword: 'password123',
  });
  assert.equal(ok.valid, true);
});

test('validateWorkspaceInput validates name length, description, and category', () => {
  const invalid = validateWorkspaceInput({
    name: 'ab',
    description: '',
    category: 'Unknown',
  });
  assert.equal(invalid.valid, false);
  assert.ok(invalid.errors.name);
  assert.ok(invalid.errors.description);
  assert.ok(invalid.errors.category);

  const valid = validateWorkspaceInput({
    name: 'Q1 Platform Reliability',
    description: 'Cross-device runbook and failover drills.',
    category: 'Engineering',
  });
  assert.equal(valid.valid, true);
});

test('validateTaskInput and validateNoteInput reject blank titles', () => {
  assert.equal(validateTaskInput('   ').valid, false);
  assert.equal(validateTaskInput('Review schema migrations').valid, true);
  assert.equal(validateNoteInput('').valid, false);
  assert.equal(validateNoteInput('Architecture Brief').valid, true);
});
