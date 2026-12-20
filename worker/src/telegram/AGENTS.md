# Telegram

- Route each affected file across [feature boundaries](../../../docs/telegram-architecture.md#seam-overview). Follow the linked behavior contract for the seam being changed.
- Preserve exact importer and entry pairs in `scripts/ci/check-architecture-boundaries.ts`. Update allowlists, callers and role guards together on [moves](../../../docs/telegram-architecture.md#structural-change-policy). Import implementations directly without compatibility barrels or forwarding exports.
- Keep scheduling in `worker/src/cron/telegram/` and registered adapters with their existing owners. Shared contracts and Mini App UI stay independent of Worker implementation.
- Keep HTTP-bearing code unreachable from Heavy. Preserve the [single Bot API transport](../../../docs/telegram-architecture.md#8-outbound-transport) and narrowly scoped outbox and transport entries.
- Preserve webhook authentication, signed initData validation, idempotent updates and durable delivery evidence.
