NODE ?= node
.PHONY: test test-ops test-integration test-e2e smoke architecture-check image-build preflight release-check backup-verify restore-rehearsal deploy-staging prod-promote rollback

test:
	$(NODE) --test

test-ops:
	$(NODE) --test test/ops-*.test.mjs

test-integration:
	$(NODE) --test test/ops-*.test.mjs test/runtime-contract.test.mjs test/runtime-poll.test.mjs

test-e2e:
	$(NODE) --test test/runtime-learning.test.mjs

architecture-check:
	$(NODE) tools/architecture/cli.mjs check

image-build:
	docker build -f Dockerfile.runtime -t telegram-runtime-local .

smoke:
	@test -n "$(IMAGE)" || { echo 'Set IMAGE to the image under test' >&2; exit 1; }
	docker run --rm --network none --read-only --tmpfs /tmp -v "$(CURDIR)/test:/app/test:ro" --entrypoint node "$(IMAGE)" --test test/runtime-contract.test.mjs test/runtime-poll.test.mjs test/runtime-learning.test.mjs

preflight release-check:
	$(NODE) tools/ops/preflight.mjs "$(IMAGE)" "$(REGISTRY)" "$(CONTRACT)" "$(CONTENT_DIR)" "$(ENVIRONMENT)"
	@echo 'Local preflight only. It does not authorize deployment.'

backup-verify:
	@test -n "$(SNAPSHOT)" || { echo 'Set SNAPSHOT' >&2; exit 1; }
	$(NODE) tools/ops/snapshot-cli.mjs verify "$(SNAPSHOT)"

restore-rehearsal:
	@test -n "$(SNAPSHOT)" || { echo 'Set SNAPSHOT to synthetic data only' >&2; exit 1; }
	$(NODE) tools/ops/snapshot-cli.mjs restore-rehearsal "$(SNAPSHOT)" --synthetic

# Operator-only targets on a separately prepared Linux host. No sudo is invoked.
export ENVIRONMENT RUN_ID
deploy-staging:
	@test "$$ENVIRONMENT" = staging || { echo 'Set ENVIRONMENT=staging' >&2; exit 1; }
	@case "$$RUN_ID" in ''|*[!0-9]*|0*) echo 'Set RUN_ID to a positive run ID' >&2; exit 1 ;; esac
	/usr/bin/node /opt/telegram-runtime/tools/ops/linux-host.mjs staging "$$RUN_ID"

prod-promote:
	@test "$$ENVIRONMENT" = production || { echo 'Set ENVIRONMENT=production' >&2; exit 1; }
	@case "$$RUN_ID" in ''|*[!0-9]*|0*) echo 'Set RUN_ID to a positive run ID' >&2; exit 1 ;; esac
	/usr/bin/node /opt/telegram-runtime/tools/ops/linux-host.mjs production "$$RUN_ID"

rollback:
	@case "$$ENVIRONMENT" in staging|production) ;; *) echo 'Set ENVIRONMENT=staging or production' >&2; exit 1 ;; esac
	/usr/bin/node /opt/telegram-runtime/tools/ops/linux-host.mjs "$$ENVIRONMENT" rollback
