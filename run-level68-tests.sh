#!/bin/bash
cd "$(dirname "$0")"
: > /tmp/level68-tests.log
run() {
  name="$1"; shift
  echo "=== $name ===" >> /tmp/level68-tests.log
  "$@" >> /tmp/level68-tests.log 2>&1
  echo "exit:$? ($name)" >> /tmp/level68-tests.log
}
run auth-rbac npm run test:auth-rbac
run player-ratings npm run test:player-ratings
run training-restrictions-service npx ts-node test/training-restrictions.service.test.ts
run training-type-catalog npx ts-node test/training-type-catalog.service.test.ts
run residency-fpr-booking-gate npx ts-node test/residency-fpr-booking-gate.test.ts
run support-media-recovery node --test test/support-media-recovery-closure.test.mjs
run admin-ui-auth-isolation npx ts-node test/admin-ui-auth-isolation.test.ts
echo DONE >> /tmp/level68-tests.log
