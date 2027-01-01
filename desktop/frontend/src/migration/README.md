# Legacy migration: read-only preflight and two narrowly scoped metadata actions

This new preview-only workspace/settings entry uses the existing appearance panel's
project-owned typography, borders, spacing and localized dark/light token strategy.
It does not reproduce a full legacy data-migration/apply workflow or claim native
screenshot parity. No legacy archive assets, credentials, or paths are included.

Integration: import `MigrationPage` from `MigrationPage.tsx`, `MigrationBinding`
from `model.ts`, and `migration.css?inline` into the existing desktop shadow root.
Pass the generated real Wails `SelectPreviewMigrationPlan(confirmedSnapshot)` only
if the native method exists. Optional `onBusyChange` lets the shell prevent route
navigation while the trusted chooser/backend inspection is active. The panel
accepts no path, performs no automatic discovery/read on mount, and requests
only `true` after a fresh explicit checkbox and click. Cancellation, invalid
result, rejected transport, and unavailable bridge are separate states. New
selection clears old data; no result is retried, saved or applied automatically.

`model.ts` projects only allowlisted v1 wire metadata from
`internal/legacymigration/plan.go`, `plan_rows.go` and `report.go`. It checks
schema, non-executable plan gates, hash format, bounded safe counts, canonical
row IDs, names and kernel label hints, known enum/issue tokens, unique row refs,
unique available legacy IDs, basic relation/disposition consistency, and matching
report/summary counts. UI issue counts include global and per-record occurrences;
multiple issues can belong to a record. Only group/profile rows remain in the
presentational model (20 per page); extension/assignment records contribute counts
only. Names are ordinary escaped text; no paths, raw payloads, opaque content,
credentials, unknown DTO fields, or native error details are rendered. A returned
checksum is not a signature, permission, or renderer-side recomputation. Actual
SQLite snapshot verification, deterministic digest, permissions, and read-only
inspection are backend responsibilities. The user must still select a verified
separate offline snapshot. The plan itself is never executable. The read-only plan does not decrypt,
create profiles, copy/restore browser data, resolve kernel mappings or execute browsers.
Only the two separately authorized metadata actions below can change the preview store.

Synthetic tests (no real user data, file chooser, network or native migration):

```sh
cd desktop/frontend
npm run build
node --experimental-strip-types --test src/migration/tests/*.test.mjs
```

Tests cover bounds/flags/shape/reconciliation, ignored extra wire fields,
cancellation, malformed receipt, transport rejection, strict explicit consent,
duplicate-click guard, paging, literal names, localized UI transitions, replaced
bridge result invalidation, and no false success/unavailable state. A native
build still needs human verification with a separately created synthetic offline
SQLite snapshot and native chooser; jsdom is not native screenshot verification.


## Optional: adding verified group names to the isolated preview

With the complete native group-stage binding, a successful preflight with eligible
groups exposes a separate action. Use the [offline CLI](../../../cmd/legacy-snapshot/README.md)
to stage the specific groups first. A second native directory picker selects that
staging directory. No paths or row contents are submitted by the renderer. The
native backend reads and verifies the private snapshot, exact plan and canonical
manifest, then returns a short-lived ticket, exact preview rows and manifest digest.
The UI displays 20 rows per page. The affirmative checkbox becomes available after
visiting all pages. A separate click submits the ticket/digest once. Readback
verifies the persisted group list. A stale ticket or ambiguous outcome is not
retried automatically; the original snapshot selection expires after ten minutes.
Selecting again or discarding revokes the old capability. Transient/untrusted native
error messages, local paths, and unknown payload fields are not rendered.

No existing group is merged or overwritten. An exact prior import is recognized
only by persisted provenance, and replay reports modified/deleted groups without
restoring them. Before opting in, keep a separate offline copy of the **preview**
state if you may need to downgrade to an older preview binary: older builds with
strict snapshot validation may not read the optional receipt. The legacy app and
its original database are unchanged. A green synthetic JS or native-boundary test
is not evidence of running the full migration on a real user's files.


## Optional: create one new empty profile from a reviewed active name

1. Select a verified offline snapshot and run the read-only preflight. Only an
   active plaintext metadata candidate with a verified row/legacy ID/name and
   recognized family is eligible; opaque, recycled, blocked and unknown rows
   never receive a create control.
2. Under **Create one empty profile from a reviewed name**, choose precisely one
   row and click **Check source row and previous mapping**. The native backend
   independently rechecks the current frozen source/plan and any prior import
   ledger entry. This read-only check needs no selected target or installed
   browser. If a prior mapping exists, the UI verifies its active/archive/missing
   partition by reading both lists; a previous mapping is never recreated.
3. If no prior mapping exists, enter the new name yourself, choose an existing
   project with its observed revision (or explicitly select no project), select
   the applicable browser family, then select an exact verified installed
   generation. There is no default/automatic or “latest” mapping; an unknown or
   prerelease channel requires an additional explicit acknowledgement.
4. **Review exact mapping** rechecks the selected source and all target data
   natively. Review the exact source row, legacy ID/name, target name, group and
   revision, installed family, tag, asset digest, verified tree digest and review
   digest. The native ticket is short-lived, single-use, and invalidated by
   replacing the snapshot or another native review. The group and profile
   panels block one another while holding a live review or an in-flight request.
5. After checking the separate empty-profile consent checkbox, click **Create one
   empty profile**. Only the ticket, review digest and an explicit true are
   submitted. Native apply rechecks the reviewed source and local mapping before
   a single atomic metadata creation and provenance entry. The renderer then
   independently reads back the exact new ID, revision 1, target fields and
   default empty metadata, and rejects a purported new ID already seen in its
   initial active list. No automatic retries, merges, archive restores, browser
   launches, identity settings, UA/fingerprints, credentials, cookies, history,
   extension data, directory or browser content copies. A stale, malformed or
   uncertain result needs manual reconciliation on the Profiles page.

The only imported field from the eligible legacy profile is the reviewed name
(as a reference; the user may explicitly enter a different new name). The new
browser profile is independent: legacy group and version hints are not applied.
The native store records permanent source provenance so later snapshots of the
same legacy record cannot silently create another target, even if the first was
modified, archived or deleted. Keep a separate backup of the preview state
before any downgrade to a binary that cannot read the new receipt.

The built-entry DOM suites exercise the generated Wails wrappers with synthetic
responses, including history with no installed generation, reviewed ticket
cancellation, both panel locks, exact confirmation and independent readback.
They are **not** evidence of a native full migration or of running either
browser. The Go boundary/store tests separately validate native transaction
semantics; the feature remains preview-only.

### 当前预览元数据的 SQLite 等价性检查（不是迁移）

明确点击「检查当前预览元数据能否无损转为 SQLite」时，宿主仅在已有
正常预览 profile store 已经打开的情况下，短暂复核原独占锁及当前固定
metadata 文件的身份和完整摘要，保留独立描述符及有界字节；不调用打开服务
或新建目录的路径。释放业务协调锁和 store 锁后，严格解码 schema-2 JSON，
在内存 SQLite schema-1 候选中规范化编码，再独立检查完整性、外键、精确
schema、完整原义及全部历史账本、编号高水位，随后重新复核同一 store 与
原摘要/文件身份。每个应用最多一个转换，内部上下文限时；计算期间可离开
迁移页面，不阻塞正常导航，迟到回复不显示在新页面。忙碌、来源变化、
不可用、失败均不显示旧成功或臆造计数，从不自动重试。

通过时只报告这一观察的聚合计数及结构版本，不返回名称、ID、摘要、路径、
原始元数据、具体编号或 SQLite 数据。不检查 browser-data 内容、旧版数据、
Cookie、凭据、浏览历史、独立标签库或其他存储，不写任何 SQLite 文件、临时
sidecar、备份或生产元数据库。这不表示实际存储迁移、恢复演练或新库已启用。
真实切换、可靠恢复、授权目标目录、平台持久性和运行兼容性仍需分别验证。
