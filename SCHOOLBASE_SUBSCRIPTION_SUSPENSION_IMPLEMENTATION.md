# SchoolBase Subscription Suspension Implementation

## Goal

Suspend all school-specific access consistently after the paid subscription grace period ends, while keeping renewal, support, payment verification, and platform-administrator access available.

## Policy

- ACTIVE: normal access
- EXPIRING: normal access with renewal warnings
- GRACE_PERIOD: normal access until the configured grace deadline
- SUSPENDED/CANCELLED/TRIAL_EXPIRED/PENDING: school operational APIs are blocked; school users can still log in and reach renewal/support
- Suspended-state messaging is shown after login so administrators can review the status and pay to restore access
- Renewed or reactivated school: access restored immediately

## Scope

### Authentication and sessions
- [x] Allow school-admin/staff/teacher login for suspended schools so they can reach renewal
- [x] Allow parent login and session verification regardless of subscription state
- [x] Return school subscription status during session verification for post-login messaging
- [x] Preserve renewal/support/platform access for suspended schools

### Backend tenant enforcement
- [x] Add reusable school subscription middleware
- [x] Apply middleware to parent routes
- [x] Apply middleware to teacher routes
- [x] Apply middleware to staff routes
- [x] Apply middleware to bursar routes
- [x] Apply middleware to report-card routes
- [x] Apply middleware to PDF routes
- [x] Apply middleware to results-engine routes
- [x] Apply suspended checks to public admissions settings and submission
- [x] Apply suspended checks to public admissions status and reply
- [x] Apply suspended checks to public result and PDF routes

### Public pages and APIs
- [x] Add structured `SCHOOL_SUBSCRIPTION_SUSPENDED` response
- [x] Add reusable SchoolBase suspension screen
- [ ] Audit less-common public and staff routes
- [ ] Create a dedicated public suspension page for school website routes
- [ ] Add direct API integration tests

### Renewal and platform operations
- [x] Existing Paystack renewal restores ACTIVE status
- [x] Existing Flutterwave renewal restores ACTIVE status
- [ ] Add audited manual reactivation support for authorised platform administrators
- [ ] Test grace-period boundary and renewal race conditions

### Testing
- [x] Subscription route-policy unit tests
- [ ] Admin suspended-state integration test
- [ ] Teacher existing-session suspension test
- [ ] Parent existing-session suspension test
- [ ] Staff existing-session suspension test
- [ ] Public result direct API test
- [ ] Public report-card/PDF direct access test
- [ ] Public admissions direct access test
- [ ] Renewal restores access test
- [ ] Platform administrator bypass test
- [ ] Cross-school isolation test
- [ ] Grace-period deadline boundary test

## Implementation progress

### Completed
- [x] Existing `checkSubscription()` service
- [x] Existing 3-day grace-period calculation
- [x] Existing hourly expiry-to-suspended job
- [x] Central admin API exemption helper
- [x] Admin layout subscription check
- [x] Subscription renewal/support recovery routes
- [x] Subscription policy unit tests
- [x] Reusable `requireTenantSubscription` middleware
- [x] Keep school-admin/staff/teacher authentication available when subscription is inactive
- [x] Keep parent login and verification outside tenant subscription enforcement
- [x] Parent, teacher, staff, and bursar route guards
- [x] Report-card and results-engine route guards
- [x] Individual, bulk, and ranking PDF subscription checks
- [x] Public result checker and public PDF checks
- [x] Public admissions settings, submission, status, and reply checks
- [x] Auth/session verification reports school subscription status without rejecting the session
- [x] Reusable frontend suspension screen
- [x] Public admissions, public results, parent results, and PDF UI handling

### In progress
- [ ] Remaining direct-route audit and integration tests
- [ ] Live VPS deployment verification for public result checker scope/suspension responses

### Blocked or deferred
- [ ] Audited temporary-exception model, if approved

## Validation log

- 2026-12-23: Central subscription guard tests passed.
- 2026-12-23: Backend typecheck/build passed for subscription guard changes.
- 2026-12-23: Frontend typecheck/build passed for layout changes.
- 2026-12-23: Backend typecheck/build and 5 subscription policy tests passed after tenant/auth/public enforcement changes.
- 2026-12-23: Public admissions, public results, parent results, and PDF suspension UI/proxy handling added.
- 2026-12-23: Frontend production build passed after suspension UI changes.
- 2026-12-23: Public result checker mapped `SCHOOL_SCOPE_REQUIRED` to a professional verification/retry state instead of exposing the raw infrastructure code.
- 2026-12-23: Public, PDF, and PIN suspension branches preserve `SCHOOL_SUBSCRIPTION_SUSPENDED` handling.
- 2026-12-23: Corrected login policy: suspended schools can log in and reach renewal; subscription enforcement remains on tenant operations APIs. Parent login/verification exemption test passes.

## Deployment notes

- Backend and frontend deployment are separate.
- No database migration is currently expected.
- Deploy backend first, verify health, then deploy frontend.
- Test with a non-production suspended school or platform staging setup before production rollout.
