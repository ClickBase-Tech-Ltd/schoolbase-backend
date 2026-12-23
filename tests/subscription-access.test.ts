import assert from 'node:assert/strict';
import test from 'node:test';
import {
  isParentAuthenticationRoute,
  isSubscriptionExemptRequest,
} from '../src/middleware/subscriptionGuard.js';

test('subscription enforcement allows only identity, recovery, support, and payment routes', () => {
  assert.equal(isSubscriptionExemptRequest('/verify', 'POST'), true);
  assert.equal(isSubscriptionExemptRequest('/subscribe/data', 'GET'), true);
  assert.equal(isSubscriptionExemptRequest('/subscription/status', 'GET'), true);
  assert.equal(isSubscriptionExemptRequest('/subscription/receipts', 'GET'), true);
  assert.equal(isSubscriptionExemptRequest('/support/data', 'GET'), true);
  assert.equal(isSubscriptionExemptRequest('/paystack/webhook', 'POST'), true);
  assert.equal(isSubscriptionExemptRequest('/impersonate', 'POST'), true);
});

test('billing recovery reads can access school and subscription profile data', () => {
  assert.equal(isSubscriptionExemptRequest('/school/school-1', 'GET'), true);
  assert.equal(isSubscriptionExemptRequest('/school/school-1/setup-status', 'GET'), true);
  assert.equal(isSubscriptionExemptRequest('/subscription/status', 'GET'), true);
  assert.equal(isSubscriptionExemptRequest('/admissions/notifications', 'GET'), true);
});

test('settings and operational result routes require an active subscription', () => {
  assert.equal(isSubscriptionExemptRequest('/settings/data', 'GET'), false);
  assert.equal(isSubscriptionExemptRequest('/results/data', 'GET'), false);
  assert.equal(isSubscriptionExemptRequest('/results/assessment-1', 'GET'), false);
  assert.equal(isSubscriptionExemptRequest('/students/data', 'GET'), false);
  assert.equal(isSubscriptionExemptRequest('/school/school-1', 'PATCH'), false);
  assert.equal(isSubscriptionExemptRequest('/admissions/notifications/application-1/read', 'PATCH'), false);
});

test('similar route names without a path boundary remain protected', () => {
  assert.equal(isSubscriptionExemptRequest('/subscription-status', 'GET'), false);
  assert.equal(isSubscriptionExemptRequest('/supporting', 'GET'), false);
  assert.equal(isSubscriptionExemptRequest('/subscribernotes', 'GET'), false);
});

test('preflight requests remain exempt', () => {
  assert.equal(isSubscriptionExemptRequest('/students/data', 'OPTIONS'), true);
});

test('parent login and session verification bypass subscription enforcement while tenant APIs remain guarded', () => {
  assert.equal(isParentAuthenticationRoute('/login', 'POST'), true);
  assert.equal(isParentAuthenticationRoute('/verify', 'POST'), true);
  assert.equal(isParentAuthenticationRoute('/dashboard', 'GET'), false);
  assert.equal(isParentAuthenticationRoute('/login', 'GET'), false);
  assert.equal(isSubscriptionExemptRequest('/results/data', 'GET'), false);
});
