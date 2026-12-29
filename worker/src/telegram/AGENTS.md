# Telegram

- Route each affected file across [feature boundaries](../../../docs/telegram-architecture.md#seam-overview). Follow the linked behavior contract for the seam being changed.
- Preserve exact importer and entry pairs in `scripts/ci/check-architecture-boundaries.ts`. Update allowlists, callers and role guards together on [moves](../../../docs/telegram-architecture.md#structural-change-policy). Import implementations directly without compatibility barrels or forwarding exports.
- Keep Common independent. Store owns row types and operation batches. Commands and callbacks use Presentation and Settings directly. Keep imports into Webhook inside Webhook and avoid cycles, including type-only cycles.
- Keep scheduling in `worker/src/cron/telegram/` and registered adapters with their existing owners. Shared contracts and Mini App UI stay independent of Worker implementation.
- Keep HTTP entrypoints, Ops, Presentation and Settings unreachable from Heavy. Format digest bodies in `worker/src/telegram/digest/digest-message.ts` without transport imports. Preserve the [single Bot API transport](../../../docs/telegram-architecture.md#8-outbound-transport) and narrowly scoped outbox and transport entries.
- Preserve webhook authentication, signed initData validation, idempotent updates and durable delivery evidence.
