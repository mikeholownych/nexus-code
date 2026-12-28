# Remediation queue by track

Use [the execution rules](REMEDIATION.md). Each row has a proposed conservative predecessor set. A predecessor must be integrated and checked before the dependent slice is accepted. Resolve additional source dependencies and file conflicts before starting. Slice names link to the frozen [audit contracts](DEFECT_REMEDIATION_PLAN.md).

| Track | Slice | Wait for | Batch | Contract | Findings |
|---|---|---|---|---|---|
| A | [DR01](DEFECT_REMEDIATION_PLAN.md#dr01--validate-before-deletion) · L700 | Intake | 1 | Validate before deletion | D01, D02 |
| A | [DR116](DEFECT_REMEDIATION_PLAN.md#dr116--resolve-the-intended-checkpoint-and-protect-existing-files) · L1639 | DR01 | 60 | Resolve the intended checkpoint and protect existing files | D235, D236, D237, D238 |
| A | [DR117](DEFECT_REMEDIATION_PLAN.md#dr117--verify-snapshot-contents-and-both-git-trees) · L1648 | DR116 | 60 | Verify snapshot contents and both Git trees | D239, D240 |
| A | [DR118](DEFECT_REMEDIATION_PLAN.md#dr118--match-comparison-coverage-to-restore-scope) · L1657 | DR117 | 61 | Match comparison coverage to restore scope | D241, D242 |
| A | [DR119](DEFECT_REMEDIATION_PLAN.md#dr119--recover-from-failed-publication) · L1666 | DR118 | 62 | Recover from failed publication | D243 |
| A | [DR120](DEFECT_REMEDIATION_PLAN.md#dr120--keep-failed-pruning-recoverable) · L1672 | DR119 | 62 | Keep failed pruning recoverable | D244, D245, D246, D247 |
| A | [DR106](DEFECT_REMEDIATION_PLAN.md#dr106--coordinate-startup-and-collection) · L1558 | DR120 | 55 | Coordinate startup and collection | D214, D215 |
| A | [DR107](DEFECT_REMEDIATION_PLAN.md#dr107--require-deliberate-acknowledgement-and-bound-first-run-work) · L1565 | DR106 | 55 | Require deliberate acknowledgement and bound first-run work | D216, D217, D218 |
| A | [DR108](DEFECT_REMEDIATION_PLAN.md#dr108--resolve-the-intended-store-and-selection) · L1575 | DR107, DR01 | 56 | Resolve the intended store and selection | D219, D220 |
| A | [DR109](DEFECT_REMEDIATION_PLAN.md#dr109--preserve-preview-options-and-disclose-incomplete-cleanup) · L1582 | DR108 | 56 | Preserve preview options and disclose incomplete cleanup | D221, D222 |
| A2 | [DR237](DEFECT_REMEDIATION_PLAN.md#dr237--make-archive-appends-recoverable) · L2595 | Intake | 121 | Make archive appends recoverable | D464, D465 |
| A2 | [DR238](DEFECT_REMEDIATION_PLAN.md#dr238--reconcile-exported-history-with-the-saved-record) · L2602 | DR237 | 121 | Reconcile exported history with the saved record | D466, D467 |
| A2 | [DR242](DEFECT_REMEDIATION_PLAN.md#dr242--complete-private-and-exclusive-writes) · L2633 | DR238 | 123 | Complete private and exclusive writes | D473, D474 |
| A2 | [DR239](DEFECT_REMEDIATION_PLAN.md#dr239--distinguish-source-health-from-excerpt-integrity) · L2611 | DR242, DR238 | 122 | Distinguish source health from excerpt integrity | D468, D469 |
| A2 | [DR240](DEFECT_REMEDIATION_PLAN.md#dr240--validate-receipt-inputs-and-preserve-new-chain-links) · L2618 | DR239 | 122 | Validate receipt inputs and preserve new chain links | D470, D471 |
| A2 | [DR241](DEFECT_REMEDIATION_PLAN.md#dr241--report-the-publication-stage-accurately) · L2625 | DR240 | 122 | Report the publication stage accurately | D472 |
| A2 | [DR243](DEFECT_REMEDIATION_PLAN.md#dr243--check-ignore-rules-and-diagnostic-output) · L2640 | DR241, DR242 | 123 | Check ignore rules and diagnostic output | D475, D476, D477 |
| B | [DR09](DEFECT_REMEDIATION_PLAN.md#dr09--enforce-session-scope-at-both-commit-entry-points) · L771 | DR01 | 6 | Enforce session scope at both commit entry points | D14, D15 |
| B | [DR10](DEFECT_REMEDIATION_PLAN.md#dr10--keep-the-index-scoped-to-literal-filenames) · L778 | DR09 | 6 | Keep the index scoped to literal filenames | D16, D17 |
| B | [DR11](DEFECT_REMEDIATION_PLAN.md#dr11--preserve-file-bytes-across-review-and-revert) · L785 | DR10 | 6 | Preserve file bytes across review and revert | D21 |
| B | [DR85](DEFECT_REMEDIATION_PLAN.md#dr85--persist-and-recheck-the-intended-source-and-destination) · L1385 | DR11 | 44 | Persist and recheck the intended source and destination | D168, D169, D170 |
| B | [DR86](DEFECT_REMEDIATION_PLAN.md#dr86--protect-destination-files-and-operations) · L1395 | DR85 | 45 | Protect destination files and operations | D171, D172 |
| B | [DR87](DEFECT_REMEDIATION_PLAN.md#dr87--preserve-task-staging-on-refusal) · L1402 | DR86 | 45 | Preserve task staging on refusal | D173 |
| B | [DR88](DEFECT_REMEDIATION_PLAN.md#dr88--respect-git-removal-decisions-and-report-partial-completion) · L1410 | DR87 | 46 | Respect Git removal decisions and report partial completion | D174, D175, D176 |
| B | [DR89](DEFECT_REMEDIATION_PLAN.md#dr89--distinguish-missing-detached-and-unrelated-checkouts) · L1418 | DR88 | 46 | Distinguish missing, detached and unrelated checkouts | D177, D178 |
| B | [DR90](DEFECT_REMEDIATION_PLAN.md#dr90--copy-the-workspace-snapshot-faithfully) · L1427 | DR89 | 47 | Copy the workspace snapshot faithfully | D179, D180, D181 |
| B | [DR91](DEFECT_REMEDIATION_PLAN.md#dr91--validate-retained-exchanges-and-summaries) · L1435 | DR90 | 47 | Validate retained exchanges and summaries | D182, D183 |
| B | [DR92](DEFECT_REMEDIATION_PLAN.md#dr92--prove-integration-against-the-current-target) · L1444 | DR91 | 48 | Prove integration against the current target | D184, D185 |
| B | [DR93](DEFECT_REMEDIATION_PLAN.md#dr93--keep-live-work-and-task-registrations) · L1451 | DR92 | 48 | Keep live work and task registrations | D186, D187, D188 |
| B | [DR94](DEFECT_REMEDIATION_PLAN.md#dr94--keep-source-edits-through-backup-and-rebase) · L1461 | DR93 | 49 | Keep source edits through backup and rebase | D189, D190 |
| B | [DR95](DEFECT_REMEDIATION_PLAN.md#dr95--recheck-both-checkouts-before-preparing-the-merge) · L1468 | DR94 | 49 | Recheck both checkouts before preparing the merge | D191, D192 |
| B | [DR96](DEFECT_REMEDIATION_PLAN.md#dr96--retire-obsolete-branch-and-checkout-state) · L1477 | DR95 | 50 | Retire obsolete branch and checkout state | D193, D194 |
| B | [DR97](DEFECT_REMEDIATION_PLAN.md#dr97--preserve-distinct-names-when-copying-ignored-files) · L1484 | DR96, DR90 | 50 | Preserve distinct names when copying ignored files | D195 |
| B | [DR98](DEFECT_REMEDIATION_PLAN.md#dr98--use-the-bound-checkout-throughout-the-session) · L1492 | DR97 | 51 | Use the bound checkout throughout the session | D196, D197 |
| B | [DR99](DEFECT_REMEDIATION_PLAN.md#dr99--preserve-session-metadata-on-progress-writes) · L1499 | DR98 | 51 | Preserve session metadata on progress writes | D198, D199, D200 |
| B | [DR100](DEFECT_REMEDIATION_PLAN.md#dr100--preserve-unfinished-operation-records) · L1507 | DR99 | 51 | Preserve unfinished operation records | D201 |
| B | [DR101](DEFECT_REMEDIATION_PLAN.md#dr101--replace-task-specific-evidence-atomically) · L1515 | DR100 | 52 | Replace task-specific evidence atomically | D202, D203, D204 |
| B | [DR102](DEFECT_REMEDIATION_PLAN.md#dr102--resolve-the-selected-workspace-and-physical-record) · L1525 | DR101 | 53 | Resolve the selected workspace and physical record | D205, D206, D207 |
| B | [DR103](DEFECT_REMEDIATION_PLAN.md#dr103--rebuild-damaged-and-stale-listing-caches) · L1533 | DR102 | 53 | Rebuild damaged and stale listing caches | D208, D209 |
| B | [DR104](DEFECT_REMEDIATION_PLAN.md#dr104--keep-logical-ids-and-storage-files-unambiguous) · L1542 | DR103 | 54 | Keep logical IDs and storage files unambiguous | D210, D211, D213 |
| B | [DR105](DEFECT_REMEDIATION_PLAN.md#dr105--distinguish-missing-unreadable-and-incompatible-state) · L1550 | DR104 | 54 | Distinguish missing, unreadable and incompatible state | D212 |
| B | [DR110](DEFECT_REMEDIATION_PLAN.md#dr110--respect-protection-metadata-before-deletion) · L1591 | DR105, DR109, DR104 | 57 | Respect protection metadata before deletion | D223, D224 |
| B | [DR111](DEFECT_REMEDIATION_PLAN.md#dr111--account-for-operation-diffs-and-reconcile-the-cache) · L1598 | DR110 | 57 | Account for operation diffs and reconcile the cache | D225, D226 |
| B | [DR112](DEFECT_REMEDIATION_PLAN.md#dr112--bind-baselines-to-complete-session-and-workspace-identity) · L1607 | DR111, DR110 | 58 | Bind baselines to complete session and workspace identity | D227, D228 |
| B | [DR113](DEFECT_REMEDIATION_PLAN.md#dr113--include-workspace-flights-and-recheck-their-identity) · L1616 | DR112, DR109, DR111 | 59 | Include workspace flights and recheck their identity | D229, D230 |
| B | [DR114](DEFECT_REMEDIATION_PLAN.md#dr114--reconstruct-flight-status-and-isolate-malformed-records) · L1623 | DR113 | 59 | Reconstruct flight status and isolate malformed records | D231, D232 |
| B | [DR115](DEFECT_REMEDIATION_PLAN.md#dr115--surface-replay-failures-to-people-and-scripts) · L1630 | DR114 | 59 | Surface replay failures to people and scripts | D233, D234 |
| C | [DR56](DEFECT_REMEDIATION_PLAN.md#dr56--resolve-the-intended-directory-entry) · L1146 | Intake | 29 | Resolve the intended directory entry | D104, D105 |
| C | [DR57](DEFECT_REMEDIATION_PLAN.md#dr57--enforce-unique-edits-and-preserve-line-boundaries) · L1155 | DR56 | 30 | Enforce unique edits and preserve line boundaries | D106, D107, D108 |
| C | [DR58](DEFECT_REMEDIATION_PLAN.md#dr58--validate-delimiters-in-language-context) · L1163 | DR57 | 30 | Validate delimiters in language context | D109 |
| C | [DR04](DEFECT_REMEDIATION_PLAN.md#dr04--one-atomic-patch-contract) · L721 | DR58 | 2 | One atomic patch contract | D04, D05, D07, D08 |
| C | [DR59](DEFECT_REMEDIATION_PLAN.md#dr59--extend-dr04-with-native-diff-round-trips) · L1169 | DR04 | 30 | Extend DR04 with native diff round trips | D110, D111 |
| C | [DR60](DEFECT_REMEDIATION_PLAN.md#dr60--compare-native-status-with-git-porcelain) · L1178 | DR59 | 31 | Compare native status with Git porcelain | D112, D113, D114, D116 |
| C | [DR61](DEFECT_REMEDIATION_PLAN.md#dr61--make-timestamp-fields-machine-readable) · L1187 | DR60, DR59 | 31 | Make timestamp fields machine-readable | D115 |
| C | [DR143](DEFECT_REMEDIATION_PLAN.md#dr143--recheck-the-caller-after-startup-and-isolate-worker-failures) · L1854 | DR61 | 74 | Recheck the caller after startup and isolate worker failures | D287, D288 |
| C | [DR144](DEFECT_REMEDIATION_PLAN.md#dr144--drain-diagnostics-and-validate-replies) · L1861 | DR143 | 74 | Drain diagnostics and validate replies | D289, D290 |
| C | [DR145](DEFECT_REMEDIATION_PLAN.md#dr145--record-only-versions-established-by-the-operation) · L1870 | DR144, DR56 | 75 | Record only versions established by the operation | D291, D292, D293, D294 |
| C | [DR146](DEFECT_REMEDIATION_PLAN.md#dr146--preserve-conflict-checks-across-path-and-size-boundaries) · L1879 | DR145 | 75 | Preserve conflict checks across path and size boundaries | D295, D296, D297 |
| C | [DR147](DEFECT_REMEDIATION_PLAN.md#dr147--prove-edit-outcomes-before-retrying) · L1889 | DR146 | 76 | Prove edit outcomes before retrying | D298, D299 |
| C | [DR148](DEFECT_REMEDIATION_PLAN.md#dr148--propagate-unknown-outcomes-through-the-bridge) · L1896 | DR147 | 76 | Propagate unknown outcomes through the bridge | D300 |
| C | [DR149](DEFECT_REMEDIATION_PLAN.md#dr149--define-unambiguous-byte-and-line-ranges) · L1904 | DR148 | 77 | Define unambiguous byte and line ranges | D301, D302, D303, D304 |
| C | [DR150](DEFECT_REMEDIATION_PLAN.md#dr150--apply-the-read-limit-during-batch-collection) · L1913 | DR149 | 77 | Apply the read limit during batch collection | D305 |
| C | [DR151](DEFECT_REMEDIATION_PLAN.md#dr151--verify-all-inputs-to-a-repeated-read) · L1921 | DR150, DR149 | 78 | Verify all inputs to a repeated read | D306, D307, D308 |
| C | [DR152](DEFECT_REMEDIATION_PLAN.md#dr152--resolve-the-file-actually-read-by-a-shell-command) · L1929 | DR151 | 78 | Resolve the file actually read by a shell command | D309, D310 |
| C | [DR153](DEFECT_REMEDIATION_PLAN.md#dr153--release-reservations-when-a-read-did-not-deliver) · L1938 | DR152 | 79 | Release reservations when a read did not deliver | D311, D312 |
| C | [DR154](DEFECT_REMEDIATION_PLAN.md#dr154--bound-and-label-what-the-model-received) · L1945 | DR153 | 79 | Bound and label what the model received | D313, D314, D315 |
| C | [DR13](DEFECT_REMEDIATION_PLAN.md#dr13--limit-retained-myers-trace-memory) · L802 | DR154, DR11 | 8 | Limit retained Myers trace memory | D20 |
| C | [DR14](DEFECT_REMEDIATION_PLAN.md#dr14--respect-path-components-in-glob-matching) · L812 | DR13 | 9 | Respect path components in glob matching | D22 |
| C | [DR15](DEFECT_REMEDIATION_PLAN.md#dr15--make-the-trigram-filter-consistent-with-matching) · L818 | DR14 | 9 | Make the trigram filter consistent with matching | D23 |
| C | [DR16](DEFECT_REMEDIATION_PLAN.md#dr16--preserve-actual-source-declarations) · L824 | DR15 | 9 | Preserve actual source declarations | D24, D25, D26, D27, D28 |
| C | [DR17](DEFECT_REMEDIATION_PLAN.md#dr17--distinguish-text-from-transport-truncation) · L836 | DR16 | 10 | Distinguish text from transport truncation | D29 |
| C | [DR26](DEFECT_REMEDIATION_PLAN.md#dr26--use-exact-file-identities) · L906 | DR17, DR11 | 15 | Use exact file identities | D42, D43 |
| C | [DR27](DEFECT_REMEDIATION_PLAN.md#dr27--parse-hunk-bodies-without-rewriting-them) · L911 | DR26 | 15 | Parse hunk bodies without rewriting them | D44, D45 |
| D | [DR40](DEFECT_REMEDIATION_PLAN.md#dr40--cancel-paused-batches-without-restarting-work) · L1015 | Intake | 22 | Cancel paused batches without restarting work | D69 |
| D | [DR41](DEFECT_REMEDIATION_PLAN.md#dr41--validate-effective-batch-configuration) · L1021 | DR40 | 22 | Validate effective batch configuration | D70, D71 |
| D | [DR121](DEFECT_REMEDIATION_PLAN.md#dr121--distinguish-persisted-intent-from-permission-to-start) · L1683 | DR41 | 63 | Distinguish persisted intent from permission to start | D248, D249 |
| D | [DR128](DEFECT_REMEDIATION_PLAN.md#dr128--reconcile-unit-decisions-with-the-operation-summary) · L1735 | DR121 | 66 | Reconcile unit decisions with the operation summary | D259, D260 |
| D | [DR129](DEFECT_REMEDIATION_PLAN.md#dr129--enforce-independent-review-throughout-scheduling) · L1742 | DR128 | 66 | Enforce independent review throughout scheduling | D261, D262 |
| D | [DR130](DEFECT_REMEDIATION_PLAN.md#dr130--wake-at-the-operator-deadline) · L1751 | DR129 | 67 | Wake at the operator deadline | D263 |
| D | [DR136](DEFECT_REMEDIATION_PLAN.md#dr136--check-existing-ownership-before-assigning-a-driver) · L1799 | DR130 | 70 | Check existing ownership before assigning a driver | D275 |
| D | [DR137](DEFECT_REMEDIATION_PLAN.md#dr137--preserve-blocked-decisions-and-intentional-waits) · L1805 | DR136, DR130 | 70 | Preserve blocked decisions and intentional waits | D276, D277 |
| D | [DR131](DEFECT_REMEDIATION_PLAN.md#dr131--retain-independent-reasons-a-resource-is-unavailable) · L1757 | DR137 | 67 | Retain independent reasons a resource is unavailable | D264, D265, D266 |
| D | [DR132](DEFECT_REMEDIATION_PLAN.md#dr132--refresh-discovered-resource-attributes) · L1767 | DR131 | 68 | Refresh discovered resource attributes | D267 |
| D | [DR133](DEFECT_REMEDIATION_PLAN.md#dr133--preserve-preference-order-for-remaining-slots) · L1773 | DR132 | 68 | Preserve preference order for remaining slots | D268 |
| D | [DR134](DEFECT_REMEDIATION_PLAN.md#dr134--share-graph-policy-and-entry-point-preflight) · L1781 | DR133, DR129 | 69 | Share graph, policy and entry-point preflight | D269, D270, D271 |
| D | [DR135](DEFECT_REMEDIATION_PLAN.md#dr135--validate-resource-declarations-and-requirements-before-scheduling) · L1789 | DR134 | 69 | Validate resource declarations and requirements before scheduling | D272, D273, D274 |
| D | [DR138](DEFECT_REMEDIATION_PLAN.md#dr138--reconcile-cancellation-against-durable-integration-progress) · L1814 | DR135, DR137 | 71 | Reconcile cancellation against durable integration progress | D278, D279 |
| D | [DR139](DEFECT_REMEDIATION_PLAN.md#dr139--reconstruct-the-original-verification-receipt) · L1821 | DR138 | 71 | Reconstruct the original verification receipt | D280 |
| D | [DR140](DEFECT_REMEDIATION_PLAN.md#dr140--apply-the-same-lifecycle-rules-at-every-entry-point) · L1829 | DR139 | 72 | Apply the same lifecycle rules at every entry point | D281, D282 |
| D | [DR141](DEFECT_REMEDIATION_PLAN.md#dr141--report-goal-acceptance-separately-from-completed-execution) · L1838 | DR140 | 73 | Report goal acceptance separately from completed execution | D283, D284, D285 |
| D | [DR142](DEFECT_REMEDIATION_PLAN.md#dr142--preserve-explicit-scope-decisions-during-status-reads) · L1846 | DR141 | 73 | Preserve explicit scope decisions during status reads | D286 |
| D | [DR122](DEFECT_REMEDIATION_PLAN.md#dr122--replay-a-completed-decision-from-its-retained-record) · L1690 | DR142 | 63 | Replay a completed decision from its retained record | D250 |
| D | [DR123](DEFECT_REMEDIATION_PLAN.md#dr123--validate-the-translated-checks-at-draft-creation) · L1698 | DR122 | 64 | Validate the translated checks at draft creation | D251, D252 |
| D | [DR124](DEFECT_REMEDIATION_PLAN.md#dr124--avoid-unintended-proposal-and-review-requests) · L1705 | DR123, DR41 | 64 | Avoid unintended proposal and review requests | D253, D254 |
| D | [DR125](DEFECT_REMEDIATION_PLAN.md#dr125--provide-complete-inspection-within-the-sidecar-limit) · L1712 | DR124 | 64 | Provide complete inspection within the sidecar limit | D255 |
| D | [DR126](DEFECT_REMEDIATION_PLAN.md#dr126--report-the-latest-attempt-and-the-required-decision) · L1720 | DR125 | 65 | Report the latest attempt and the required decision | D256, D257 |
| D | [DR127](DEFECT_REMEDIATION_PLAN.md#dr127--align-read-only-inspection-across-interactive-clients) · L1727 | DR126, DR120 | 65 | Align read-only inspection across interactive clients | D258 |
| D2 | [DR221](DEFECT_REMEDIATION_PLAN.md#dr221--limit-changes-to-the-intended-integration-checkout) · L2476 | Intake | 113 | Limit changes to the intended integration checkout | D441, D442 |
| D2 | [DR234](DEFECT_REMEDIATION_PLAN.md#dr234--clean-up-only-the-checkout-created-for-this-attempt) · L2571 | DR221 | 119 | Clean up only the checkout created for this attempt | D459 |
| D2 | [DR222](DEFECT_REMEDIATION_PLAN.md#dr222--bind-unit-reuse-to-recorded-ownership) · L2483 | DR234 | 113 | Bind unit reuse to recorded ownership | D443, D444 |
| D2 | [DR223](DEFECT_REMEDIATION_PLAN.md#dr223--make-file-preservation-independent-of-git-display-preferences) · L2492 | DR222 | 114 | Make file preservation independent of Git display preferences | D445, D446 |
| D2 | [DR224](DEFECT_REMEDIATION_PLAN.md#dr224--round-trip-every-supported-work-unit-id) · L2499 | DR223 | 114 | Round-trip every supported work-unit ID | D447, D448 |
| D2 | [DR225](DEFECT_REMEDIATION_PLAN.md#dr225--account-for-the-entire-unit-delta) · L2508 | DR224, DR137 | 115 | Account for the entire unit delta | D449 |
| D2 | [DR226](DEFECT_REMEDIATION_PLAN.md#dr226--stabilize-rename-evidence) · L2514 | DR225 | 115 | Stabilize rename evidence | D450 |
| D2 | [DR227](DEFECT_REMEDIATION_PLAN.md#dr227--reconstruct-exact-changed-paths) · L2522 | DR226 | 116 | Reconstruct exact changed paths | D451, D452 |
| D2 | [DR228](DEFECT_REMEDIATION_PLAN.md#dr228--classify-git-merge-errors-using-index-evidence) · L2529 | DR227 | 116 | Classify Git merge errors using index evidence | D453 |
| D2 | [DR229](DEFECT_REMEDIATION_PLAN.md#dr229--carry-test-intent-into-the-operation-verifier) · L2537 | DR228, DR72 | 117 | Carry test intent into the operation verifier | D454 |
| D2 | [DR230](DEFECT_REMEDIATION_PLAN.md#dr230--aggregate-heterogeneous-reports) · L2543 | DR229 | 117 | Aggregate heterogeneous reports | D455 |
| D2 | [DR231](DEFECT_REMEDIATION_PLAN.md#dr231--scope-candidate-checks-to-the-source-unit) · L2551 | DR230 | 118 | Scope candidate checks to the source unit | D456 |
| D2 | [DR232](DEFECT_REMEDIATION_PLAN.md#dr232--distinguish-final-checks-from-intermediate-obligations) · L2557 | DR231 | 118 | Distinguish final checks from intermediate obligations | D457 |
| D2 | [DR233](DEFECT_REMEDIATION_PLAN.md#dr233--compare-the-verified-files-to-the-frozen-tree) · L2565 | DR232 | 119 | Compare the verified files to the frozen tree | D458 |
| D2 | [DR235](DEFECT_REMEDIATION_PLAN.md#dr235--use-durable-ordering-for-attempts-and-decisions) · L2579 | DR233 | 120 | Use durable ordering for attempts and decisions | D460, D461 |
| D2 | [DR236](DEFECT_REMEDIATION_PLAN.md#dr236--show-the-evidence-used-by-the-quality-decision) · L2586 | DR235 | 120 | Show the evidence used by the quality decision | D462, D463 |
| E | [DR62](DEFECT_REMEDIATION_PLAN.md#dr62--retain-structured-command-evidence) · L1195 | Intake | 32 | Retain structured command evidence | D117, D118 |
| E | [DR63](DEFECT_REMEDIATION_PLAN.md#dr63--make-pty-and-pipe-results-agree) · L1202 | DR62 | 32 | Make PTY and pipe results agree | D119, D120, D121 |
| E | [DR64](DEFECT_REMEDIATION_PLAN.md#dr64--reap-children-and-report-startup-outcomes) · L1212 | DR63 | 33 | Reap children and report startup outcomes | D122, D123 |
| E | [DR65](DEFECT_REMEDIATION_PLAN.md#dr65--validate-service-requests-before-launch) · L1219 | DR64 | 33 | Validate service requests before launch | D124, D125, D126 |
| E | [DR66](DEFECT_REMEDIATION_PLAN.md#dr66--require-evidence-for-the-selected-test-scope) · L1229 | DR65 | 34 | Require evidence for the selected test scope | D127, D128 |
| E | [DR67](DEFECT_REMEDIATION_PLAN.md#dr67--count-real-executions-across-reports) · L1236 | DR66 | 34 | Count real executions across reports | D129, D130, D131 |
| E | [DR68](DEFECT_REMEDIATION_PLAN.md#dr68--discover-and-invoke-the-right-runner) · L1244 | DR67 | 34 | Discover and invoke the right runner | D132, D133 |
| E | [DR69](DEFECT_REMEDIATION_PLAN.md#dr69--own-the-deadline-and-complete-process-cleanup) · L1253 | DR68 | 35 | Own the deadline and complete process cleanup | D134, D135, D136 |
| E | [DR70](DEFECT_REMEDIATION_PLAN.md#dr70--preserve-execution-evidence-through-every-adapter) · L1261 | DR69 | 35 | Preserve execution evidence through every adapter | D137, D138, D139, D140 |
| E | [DR71](DEFECT_REMEDIATION_PLAN.md#dr71--retain-timed-out-attempt-status) · L1272 | DR70 | 36 | Retain timed-out attempt status | D141 |
| E | [DR72](DEFECT_REMEDIATION_PLAN.md#dr72--keep-mandatory-checks-in-the-reusable-verdict) · L1278 | DR71 | 36 | Keep mandatory checks in the reusable verdict | D142 |
| E2 | [DR244](DEFECT_REMEDIATION_PLAN.md#dr244--read-complete-pages-of-validation-output) · L2650 | DR243 | 124 | Read complete pages of validation output | D478, D479 |
| E2 | [DR245](DEFECT_REMEDIATION_PLAN.md#dr245--keep-commands-and-retry-choices-distinct) · L2657 | DR244 | 124 | Keep commands and retry choices distinct | D480, D481, D482 |
| E2 | [DR246](DEFECT_REMEDIATION_PLAN.md#dr246--require-a-matching-interpretable-exit-record) · L2667 | DR245 | 125 | Require a matching, interpretable exit record | D483, D484 |
| E2 | [DR247](DEFECT_REMEDIATION_PLAN.md#dr247--keep-recovery-failures-visible) · L2674 | DR246 | 125 | Keep recovery failures visible | D485, D486 |
| E2 | [DR248](DEFECT_REMEDIATION_PLAN.md#dr248--preserve-required-checks-across-planning-and-retention) · L2683 | DR247 | 126 | Preserve required checks across planning and retention | D487, D488, D489 |
| E2 | [DR249](DEFECT_REMEDIATION_PLAN.md#dr249--align-report-derivation-and-invariant-checks) · L2691 | DR248 | 126 | Align report derivation and invariant checks | D490 |
| E2 | [DR250](DEFECT_REMEDIATION_PLAN.md#dr250--reject-unavailable-or-unusable-fingerprints) · L2699 | DR249 | 127 | Reject unavailable or unusable fingerprints | D491, D492, D493 |
| E2 | [DR251](DEFECT_REMEDIATION_PLAN.md#dr251--use-the-same-scope-during-polling-and-reporting) · L2707 | DR250 | 127 | Use the same scope during polling and reporting | D494 |
| E2 | [DR252](DEFECT_REMEDIATION_PLAN.md#dr252--keep-review-transitions-and-decision-subjects-accurate) · L2715 | DR251, DR249 | 128 | Keep review transitions and decision subjects accurate | D495, D496, D497 |
| E2 | [DR253](DEFECT_REMEDIATION_PLAN.md#dr253--align-the-completion-handler-with-the-active-ledger) · L2723 | DR252, DR246 | 128 | Align the completion handler with the active ledger | D498, D499, D500 |
| E2 | [DR254](DEFECT_REMEDIATION_PLAN.md#dr254--reject-invalid-updates-atomically-per-entry) · L2733 | DR253 | 129 | Reject invalid updates atomically per entry | D501, D502 |
| E2 | [DR255](DEFECT_REMEDIATION_PLAN.md#dr255--respect-the-exact-basis-for-satisfying-a-constraint) · L2740 | DR254, DR251 | 129 | Respect the exact basis for satisfying a constraint | D503, D504 |
| E2 | [DR256](DEFECT_REMEDIATION_PLAN.md#dr256--scope-retry-history-and-preserve-attempt-identities) · L2749 | DR255, DR248 | 130 | Scope retry history and preserve attempt identities | D505, D506, D507 |
| E2 | [DR257](DEFECT_REMEDIATION_PLAN.md#dr257--reconcile-corrections-with-actual-reruns) · L2757 | DR256 | 130 | Reconcile corrections with actual reruns | D508, D509, D510 |
| E2 | [DR258](DEFECT_REMEDIATION_PLAN.md#dr258--identify-every-explicitly-targeted-requirement) · L2767 | DR257, DR254 | 131 | Identify every explicitly targeted requirement | D511, D512 |
| E2 | [DR259](DEFECT_REMEDIATION_PLAN.md#dr259--distinguish-quoted-requests-from-instructions) · L2774 | DR258 | 131 | Distinguish quoted requests from instructions | D513 |
| F | [DR02](DEFECT_REMEDIATION_PLAN.md#dr02--make-the-example-harness-reliable) · L707 | Intake | 1 | Make the example harness reliable | D13 |
| F | [DR03](DEFECT_REMEDIATION_PLAN.md#dr03--limit-schedule-cleanup-to-this-invocation) · L713 | DR02 | 1 | Limit schedule cleanup to this invocation | D03 |
| F | [DR07](DEFECT_REMEDIATION_PLAN.md#dr07--search-a-complete-calendar) · L755 | DR03 | 5 | Search a complete calendar | D11 |
| F | [DR08](DEFECT_REMEDIATION_PLAN.md#dr08--wait-for-a-fresh-trigger-job) · L761 | DR07 | 5 | Wait for a fresh trigger job | D12 |
| F | [DR42](DEFECT_REMEDIATION_PLAN.md#dr42--make-resume-durable-and-observable) · L1030 | DR08, DR41 | 23 | Make resume durable and observable | D74, D75 |
| F | [DR43](DEFECT_REMEDIATION_PLAN.md#dr43--match-receipt-claims-to-recorded-work) · L1037 | DR42 | 23 | Match receipt claims to recorded work | D76, D77 |
| F | [DR45](DEFECT_REMEDIATION_PLAN.md#dr45--enforce-one-active-job-per-schedule) · L1055 | DR43 | 24 | Enforce one active job per schedule | D81, D79 |
| F | [DR44](DEFECT_REMEDIATION_PLAN.md#dr44--preserve-utf-8-in-bounded-job-logs) · L1044 | DR45 | 23 | Preserve UTF-8 in bounded job logs | D72, D73 |
| F | [DR46](DEFECT_REMEDIATION_PLAN.md#dr46--refresh-schedule-delivery-after-a-job-resumes) · L1062 | DR44 | 24 | Refresh schedule delivery after a job resumes | D78 |
| F | [DR47](DEFECT_REMEDIATION_PLAN.md#dr47--keep-slot-selection-independent-of-reporting-limits) · L1068 | DR46 | 24 | Keep slot selection independent of reporting limits | D80, D82, D83 |
| F | [DR199](DEFECT_REMEDIATION_PLAN.md#dr199--apply-admission-and-pending-stops-before-restarting-jobs) · L2304 | DR47, DR44 | 102 | Apply admission and pending stops before restarting jobs | D401, D402 |
| F | [DR200](DEFECT_REMEDIATION_PLAN.md#dr200--unwind-failed-runner-startup) · L2311 | DR199 | 102 | Unwind failed runner startup | D403 |
| F | [DR201](DEFECT_REMEDIATION_PLAN.md#dr201--persist-the-first-stop-decision) · L2319 | DR200 | 103 | Persist the first stop decision | D404, D405 |
| F | [DR202](DEFECT_REMEDIATION_PLAN.md#dr202--enforce-log-bounds-across-exits-and-long-uptimes) · L2326 | DR201 | 103 | Enforce log bounds across exits and long uptimes | D406, D407 |
| F | [DR203](DEFECT_REMEDIATION_PLAN.md#dr203--bind-results-to-the-attempt-and-the-frozen-work) · L2335 | DR202, DR43 | 104 | Bind results to the attempt and the frozen work | D408, D409 |
| F | [DR204](DEFECT_REMEDIATION_PLAN.md#dr204--publish-and-display-one-consistent-receipt) · L2342 | DR203 | 104 | Publish and display one consistent receipt | D410, D411 |
| F | [DR205](DEFECT_REMEDIATION_PLAN.md#dr205--enforce-record-invariants-across-the-jobs-lifetime) · L2351 | DR204 | 105 | Enforce record invariants across the job's lifetime | D412, D413 |
| F | [DR206](DEFECT_REMEDIATION_PLAN.md#dr206--preserve-the-request-disposition-after-durable-acceptance) · L2358 | DR205, DR42 | 105 | Preserve the request disposition after durable acceptance | D414 |
| F | [DR207](DEFECT_REMEDIATION_PLAN.md#dr207--make-watch-ownership-follow-the-live-directory-tree) · L2366 | DR206 | 106 | Make watch ownership follow the live directory tree | D415, D416 |
| F | [DR208](DEFECT_REMEDIATION_PLAN.md#dr208--recover-incomplete-watch-sets) · L2373 | DR207 | 106 | Recover incomplete watch sets | D417, D418 |
| F | [DR209](DEFECT_REMEDIATION_PLAN.md#dr209--specify-wildcard-character-semantics) · L2382 | DR208 | 107 | Specify wildcard character semantics | D419 |
| F | [DR210](DEFECT_REMEDIATION_PLAN.md#dr210--preserve-event-timing-through-debounce) · L2388 | DR209 | 107 | Preserve event timing through debounce | D420, D421 |
| F | [DR211](DEFECT_REMEDIATION_PLAN.md#dr211--reconcile-each-attempt-before-deciding-on-the-next-job) · L2397 | DR210 | 108 | Reconcile each attempt before deciding on the next job | D422, D423, D424 |
| F | [DR212](DEFECT_REMEDIATION_PLAN.md#dr212--distinguish-rate-denials-from-unsuccessful-jobs) · L2405 | DR211 | 108 | Distinguish rate denials from unsuccessful jobs | D425 |
| F | [DR214](DEFECT_REMEDIATION_PLAN.md#dr214--guarantee-that-saved-limiter-state-can-be-restored) · L2420 | DR212, DR213 | 109 | Guarantee that saved limiter state can be restored | D428, D429 |
| F | [DR215](DEFECT_REMEDIATION_PLAN.md#dr215--keep-the-history-of-active-triggers) · L2429 | DR214 | 110 | Keep the history of active triggers | D430 |
| F | [DR216](DEFECT_REMEDIATION_PLAN.md#dr216--acknowledge-an-operator-request-only-after-durable-application) · L2435 | DR215 | 110 | Acknowledge an operator request only after durable application | D431, D432, D433 |
| F | [DR217](DEFECT_REMEDIATION_PLAN.md#dr217--align-status-output-and-process-exit-with-known-denials) · L2445 | DR216 | 111 | Align status output and process exit with known denials | D434, D435 |
| F | [DR218](DEFECT_REMEDIATION_PLAN.md#dr218--separate-current-state-from-saved-history) · L2452 | DR217 | 111 | Separate current state from saved history | D436, D437 |
| F | [DR219](DEFECT_REMEDIATION_PLAN.md#dr219--reuse-the-runners-admission-rules-without-changing-state) · L2461 | DR218 | 112 | Reuse the runner's admission rules without changing state | D438, D439 |
| F | [DR220](DEFECT_REMEDIATION_PLAN.md#dr220--construct-the-same-path-payload-for-preview-and-execution) · L2468 | DR219 | 112 | Construct the same path payload for preview and execution | D440 |
| F2 | [DR213](DEFECT_REMEDIATION_PLAN.md#dr213--preserve-the-prior-approval-file-on-failed-updates) · L2413 | Intake | 109 | Preserve the prior approval file on failed updates | D426, D427 |
| G | [DR48](DEFECT_REMEDIATION_PLAN.md#dr48--match-replies-to-the-operation-sent) · L1078 | Intake | 25 | Match replies to the operation sent | D84, D85, D86, D103 |
| G | [DR49](DEFECT_REMEDIATION_PLAN.md#dr49--own-streams-pending-requests-and-connections) · L1087 | DR48 | 25 | Own streams, pending requests and connections | D87, D88, D89, D95, D102 |
| G | [DR50](DEFECT_REMEDIATION_PLAN.md#dr50--return-complete-inventories-and-resource-contents) · L1099 | DR49 | 26 | Return complete inventories and resource contents | D90, D91, D94 |
| G | [DR51](DEFECT_REMEDIATION_PLAN.md#dr51--route-by-unambiguous-server-identity) · L1107 | DR50 | 26 | Route by unambiguous server identity | D92, D93 |
| G | [DR52](DEFECT_REMEDIATION_PLAN.md#dr52--keep-receipts-distinct-and-ordered) · L1116 | DR51 | 27 | Keep receipts distinct and ordered | D96, D97 |
| G | [DR53](DEFECT_REMEDIATION_PLAN.md#dr53--drain-starting-sessions-during-shutdown) · L1123 | DR52 | 27 | Drain starting sessions during shutdown | D98 |
| G | [DR54](DEFECT_REMEDIATION_PLAN.md#dr54--retain-distinct-progress-tokens) · L1131 | DR53 | 28 | Retain distinct progress tokens | D99 |
| G | [DR55](DEFECT_REMEDIATION_PLAN.md#dr55--bound-results-after-normalization) · L1137 | DR54 | 28 | Bound results after normalization | D100, D101 |
| G | [DR36](DEFECT_REMEDIATION_PLAN.md#dr36--correlate-stream-events-with-their-originating-request) · L984 | DR55 | 20 | Correlate stream events with their originating request | D62, D63 |
| G | [DR37](DEFECT_REMEDIATION_PLAN.md#dr37--surface-protocol-failures-through-the-high-level-client) · L991 | DR36 | 20 | Surface protocol failures through the high-level client | D67, D68 |
| G | [DR38](DEFECT_REMEDIATION_PLAN.md#dr38--support-cancellation-during-a-pending-read) · L1000 | DR37 | 21 | Support cancellation during a pending read | D64, D65 |
| G | [DR39](DEFECT_REMEDIATION_PLAN.md#dr39--preserve-session-deliverable-identity) · L1007 | DR38 | 21 | Preserve session deliverable identity | D66 |
| G | [DR167](DEFECT_REMEDIATION_PLAN.md#dr167--require-confirmation-of-the-requested-session) · L2047 | DR39 | 86 | Require confirmation of the requested session | D336 |
| G | [DR168](DEFECT_REMEDIATION_PLAN.md#dr168--validate-receipt-chain-and-gate-payloads) · L2053 | DR167 | 86 | Validate receipt, chain and gate payloads | D337, D338, D339 |
| G | [DR169](DEFECT_REMEDIATION_PLAN.md#dr169--bind-checkpoint-choices-and-listeners-to-one-prompt) · L2063 | DR168 | 87 | Bind checkpoint choices and listeners to one prompt | D340, D341 |
| G | [DR170](DEFECT_REMEDIATION_PLAN.md#dr170--finish-aborting-an-already-started-child) · L2070 | DR169 | 87 | Finish aborting an already started child | D342 |
| G | [DR171](DEFECT_REMEDIATION_PLAN.md#dr171--preserve-process-ownership-after-errors) · L2078 | DR170 | 88 | Preserve process ownership after errors | D343 |
| G | [DR172](DEFECT_REMEDIATION_PLAN.md#dr172--drain-final-replies-and-handle-stream-closure) · L2084 | DR171 | 88 | Drain final replies and handle stream closure | D344, D345, D346 |
| G | [DR173](DEFECT_REMEDIATION_PLAN.md#dr173--acknowledge-every-deferred-message-and-compaction) · L2094 | DR172 | 89 | Acknowledge every deferred message and compaction | D347, D348 |
| G | [DR174](DEFECT_REMEDIATION_PLAN.md#dr174--attribute-usage-to-the-owning-turn) · L2101 | DR173, DR39 | 89 | Attribute usage to the owning turn | D349 |
| G | [DR175](DEFECT_REMEDIATION_PLAN.md#dr175--check-replay-completeness-before-sending-updates) · L2109 | DR174, DR53 | 90 | Check replay completeness before sending updates | D350, D351 |
| G | [DR176](DEFECT_REMEDIATION_PLAN.md#dr176--preserve-literal-transcript-content-and-tool-outcomes) · L2116 | DR175, DR154 | 90 | Preserve literal transcript content and tool outcomes | D352, D353, D354 |
| H | [DR06](DEFECT_REMEDIATION_PLAN.md#dr06--reconcile-provider-reports-and-admission) · L746 | Intake | 4 | Reconcile provider reports and admission | D09, D10 |
| H | [DR21](DEFECT_REMEDIATION_PLAN.md#dr21--preserve-missing-and-refused-finish-states) · L867 | DR06 | 12 | Preserve missing and refused finish states | D36, D37 |
| H | [DR22](DEFECT_REMEDIATION_PLAN.md#dr22--validate-responses-terminal-status) · L874 | DR21 | 12 | Validate Responses terminal status | D38 |
| H | [DR25](DEFECT_REMEDIATION_PLAN.md#dr25--identify-the-worker-limit-without-guessing) · L896 | DR22 | 14 | Identify the worker limit without guessing | D41 |
| H | [DR177](DEFECT_REMEDIATION_PLAN.md#dr177--give-every-live-submission-its-own-reservation) · L2126 | DR25, DR06 | 91 | Give every live submission its own reservation | D355, D356 |
| H | [DR178](DEFECT_REMEDIATION_PLAN.md#dr178--preserve-evidence-across-streams-and-retries) · L2133 | DR177 | 91 | Preserve evidence across streams and retries | D357, D358 |
| H | [DR179](DEFECT_REMEDIATION_PLAN.md#dr179--validate-configuration-and-numeric-ranges) · L2142 | DR178 | 92 | Validate configuration and numeric ranges | D359, D360 |
| H | [DR180](DEFECT_REMEDIATION_PLAN.md#dr180--preserve-known-usage-and-missing-price-inputs) · L2149 | DR179 | 92 | Preserve known usage and missing price inputs | D361, D362 |
| H | [DR181](DEFECT_REMEDIATION_PLAN.md#dr181--make-model-prices-and-lookup-consistent) · L2158 | DR180 | 93 | Make model prices and lookup consistent | D363, D364 |
| H | [DR182](DEFECT_REMEDIATION_PLAN.md#dr182--reject-unusable-downloads-cleanly) · L2165 | DR181 | 93 | Reject unusable downloads cleanly | D365, D366 |
| H | [DR183](DEFECT_REMEDIATION_PLAN.md#dr183--keep-provider-identity-and-url-overrides-through-selection) · L2174 | DR182 | 94 | Keep provider identity and URL overrides through selection | D367, D368 |
| H | [DR184](DEFECT_REMEDIATION_PLAN.md#dr184--display-usable-connections-and-current-recent-entries) · L2181 | DR183 | 94 | Display usable connections and current recent entries | D369, D370 |
| H | [DR185](DEFECT_REMEDIATION_PLAN.md#dr185--validate-model-lists-before-accepting-or-caching-them) · L2190 | DR184 | 95 | Validate model lists before accepting or caching them | D371, D372, D373 |
| H | [DR186](DEFECT_REMEDIATION_PLAN.md#dr186--resolve-explicit-and-automatic-models-consistently) · L2198 | DR185 | 95 | Resolve explicit and automatic models consistently | D374, D375, D376 |
| H | [DR187](DEFECT_REMEDIATION_PLAN.md#dr187--keep-pending-setup-separate-from-the-committed-endpoint) · L2208 | DR186 | 96 | Keep pending setup separate from the committed endpoint | D377, D378 |
| H | [DR188](DEFECT_REMEDIATION_PLAN.md#dr188--bind-selection-and-dismissal-to-the-verified-setup) · L2215 | DR187 | 96 | Bind selection and dismissal to the verified setup | D379, D380 |
| H | [DR189](DEFECT_REMEDIATION_PLAN.md#dr189--propagate-caller-deadlines-to-model-requests) · L2224 | DR188 | 97 | Propagate caller deadlines to model requests | D381, D382 |
| H | [DR190](DEFECT_REMEDIATION_PLAN.md#dr190--make-setup-tests-independent-of-the-desktop-session) · L2231 | DR189 | 97 | Make setup tests independent of the desktop session | D383, D384 |
| H | [DR191](DEFECT_REMEDIATION_PLAN.md#dr191--identify-the-store-and-disclose-incomplete-scans) · L2240 | DR190, DR108 | 98 | Identify the store and disclose incomplete scans | D385, D386, D387 |
| H | [DR192](DEFECT_REMEDIATION_PLAN.md#dr192--check-saved-conversations-against-loader-rules) · L2248 | DR191 | 98 | Check saved conversations against loader rules | D388, D389, D390, D391 |
| H | [DR193](DEFECT_REMEDIATION_PLAN.md#dr193--distinguish-unusable-files-from-missing-optional-files) · L2259 | DR192 | 99 | Distinguish unusable files from missing optional files | D392, D393 |
| H | [DR194](DEFECT_REMEDIATION_PLAN.md#dr194--report-the-source-that-supplied-each-effective-value) · L2266 | DR193 | 99 | Report the source that supplied each effective value | D394 |
| H | [DR195](DEFECT_REMEDIATION_PLAN.md#dr195--recognize-options-and-reject-cancelled-work-at-entry) · L2274 | DR194 | 100 | Recognize options and reject cancelled work at entry | D395, D396 |
| H | [DR196](DEFECT_REMEDIATION_PLAN.md#dr196--let-interruption-end-the-confirmation-prompt) · L2281 | DR195 | 100 | Let interruption end the confirmation prompt | D397 |
| H | [DR197](DEFECT_REMEDIATION_PLAN.md#dr197--avoid-repeating-paid-probes-during-verification) · L2289 | DR196 | 101 | Avoid repeating paid probes during verification | D398 |
| H | [DR198](DEFECT_REMEDIATION_PLAN.md#dr198--verify-the-exact-target-and-preserve-uncertainty) · L2295 | DR197 | 101 | Verify the exact target and preserve uncertainty | D399, D400 |
| I | [DR73](DEFECT_REMEDIATION_PLAN.md#dr73--bind-queued-input-to-a-deliberate-action) · L1286 | Intake | 37 | Bind queued input to a deliberate action | D143, D144 |
| I | [DR74](DEFECT_REMEDIATION_PLAN.md#dr74--track-a-new-sidecar-independently-of-display-fields) · L1293 | DR73 | 37 | Track a new sidecar independently of display fields | D145, D146, D147 |
| I | [DR75](DEFECT_REMEDIATION_PLAN.md#dr75--maintain-cursor-and-layout-invariants) · L1303 | DR74 | 38 | Maintain cursor and layout invariants | D148, D149 |
| I | [DR78](DEFECT_REMEDIATION_PLAN.md#dr78--route-queued-keys-like-individual-keys) · L1329 | DR75 | 40 | Route queued keys like individual keys | D155 |
| I | [DR79](DEFECT_REMEDIATION_PLAN.md#dr79--release-hidden-focus-and-preserve-cancellation) · L1335 | DR78 | 40 | Release hidden focus and preserve cancellation | D156, D157 |
| I | [DR76](DEFECT_REMEDIATION_PLAN.md#dr76--preserve-the-distinction-between-pasted-data-and-commands) · L1310 | DR79 | 38 | Preserve the distinction between pasted data and commands | D150, D151 |
| I | [DR77](DEFECT_REMEDIATION_PLAN.md#dr77--correlate-refusal-and-steering-events) · L1319 | DR76 | 39 | Correlate refusal and steering events | D152, D153, D154 |
| I | [DR80](DEFECT_REMEDIATION_PLAN.md#dr80--navigate-the-session-change-that-the-inspector-advertises) · L1344 | DR77 | 41 | Navigate the session change that the inspector advertises | D158, D159 |
| I | [DR81](DEFECT_REMEDIATION_PLAN.md#dr81--retire-prior-presentation-state-on-restart) · L1351 | DR80 | 41 | Retire prior presentation state on restart | D160 |
| I | [DR82](DEFECT_REMEDIATION_PLAN.md#dr82--specify-the-dashboard-timeline) · L1359 | DR81 | 42 | Specify the dashboard timeline | D161, D162, D163 |
| I | [DR83](DEFECT_REMEDIATION_PLAN.md#dr83--launch-the-viewer-that-cargo-built) · L1367 | DR82 | 42 | Launch the viewer that Cargo built | D164 |
| I | [DR84](DEFECT_REMEDIATION_PLAN.md#dr84--bound-scrolling-by-the-rendered-content) · L1375 | DR83 | 43 | Bound scrolling by the rendered content | D165, D166, D167 |
| J | [DR05](DEFECT_REMEDIATION_PLAN.md#dr05--separate-t4-observations-from-eligible-evidence) · L736 | Intake | 3 | Separate T4 observations from eligible evidence | D06 |
| J | [DR12](DEFECT_REMEDIATION_PLAN.md#dr12--preserve-the-cli-outcome-and-its-evidence) · L793 | DR05 | 7 | Preserve the CLI outcome and its evidence | D18, D19 |
| J | [DR18](DEFECT_REMEDIATION_PLAN.md#dr18--acquire-and-release-the-correct-workspace) · L848 | DR12 | 11 | Acquire and release the correct workspace | D30, D31, D32 |
| J | [DR19](DEFECT_REMEDIATION_PLAN.md#dr19--require-evidence-before-awarding-a-pass) · L854 | DR18 | 11 | Require evidence before awarding a pass | D33, D34 |
| J | [DR20](DEFECT_REMEDIATION_PLAN.md#dr20--report-the-whole-candidate-delta) · L859 | DR19 | 11 | Report the whole candidate delta | D35 |
| J | [DR23](DEFECT_REMEDIATION_PLAN.md#dr23--include-every-failing-worker-in-the-flake-report) · L882 | DR20 | 13 | Include every failing worker in the flake report | D39 |
| J | [DR24](DEFECT_REMEDIATION_PLAN.md#dr24--include-omitted-evaluator-tests-in-the-maintained-suite) · L888 | DR23 | 13 | Include omitted evaluator tests in the maintained suite | D40 |
| K | [DR28](DEFECT_REMEDIATION_PLAN.md#dr28--serialize-launcher-updates) · L918 | Intake | 16 | Serialize launcher updates | D50, D54 |
| K | [DR29](DEFECT_REMEDIATION_PLAN.md#dr29--remove-only-requested-and-owned-resources) · L925 | DR28 | 16 | Remove only requested and owned resources | D51, D53 |
| K | [DR30](DEFECT_REMEDIATION_PLAN.md#dr30--resolve-the-requested-prefix-once) · L934 | DR29 | 17 | Resolve the requested prefix once | D46, D48, D49 |
| K | [DR31](DEFECT_REMEDIATION_PLAN.md#dr31--align-verification-and-managed-installation) · L942 | DR30 | 17 | Align verification and managed installation | D47, D52 |
| K | [DR32](DEFECT_REMEDIATION_PLAN.md#dr32--validate-tags-and-preserve-numeric-ordering) · L951 | DR31 | 18 | Validate tags and preserve numeric ordering | D55 |
| K | [DR33](DEFECT_REMEDIATION_PLAN.md#dr33--locate-and-identify-native-outputs) · L961 | DR32 | 19 | Locate and identify native outputs | D59, D60 |
| K | [DR34](DEFECT_REMEDIATION_PLAN.md#dr34--build-a-fresh-complete-file-inventory) · L968 | DR33 | 19 | Build a fresh, complete file inventory | D56, D58 |
| K | [DR35](DEFECT_REMEDIATION_PLAN.md#dr35--render-the-correct-homebrew-formula) · L975 | DR34 | 19 | Render the correct Homebrew formula | D57, D61 |
| K | [DR155](DEFECT_REMEDIATION_PLAN.md#dr155--establish-ownership-before-replacing-a-version-directory) · L1955 | DR35, DR31 | 80 | Establish ownership before replacing a version directory | D316 |
| K | [DR156](DEFECT_REMEDIATION_PLAN.md#dr156--keep-the-active-installation-recoverable-during-replacement) · L1961 | DR155 | 80 | Keep the active installation recoverable during replacement | D317 |
| K | [DR157](DEFECT_REMEDIATION_PLAN.md#dr157--require-every-manifest-and-lockfile-field) · L1969 | DR156 | 81 | Require every manifest and lockfile field | D318, D319 |
| K | [DR158](DEFECT_REMEDIATION_PLAN.md#dr158--validate-tag-inputs-and-version-syntax-consistently) · L1976 | DR157, DR32 | 81 | Validate tag inputs and version syntax consistently | D320, D321 |
| K | [DR159](DEFECT_REMEDIATION_PLAN.md#dr159--verify-source-version-and-binary-prerequisites) · L1985 | DR158, DR34 | 82 | Verify source version and binary prerequisites | D322, D335 |
| K | [DR160](DEFECT_REMEDIATION_PLAN.md#dr160--compare-the-complete-reported-release-number) · L1992 | DR159, DR156 | 82 | Compare the complete reported release number | D323 |
| K | [DR161](DEFECT_REMEDIATION_PLAN.md#dr161--share-platform-and-field-validation-cases) · L2000 | DR160, DR156 | 83 | Share platform and field validation cases | D324, D325 |
| K | [DR162](DEFECT_REMEDIATION_PLAN.md#dr162--compare-every-policy-field-except-the-authorized-digest-addition) · L2007 | DR161 | 83 | Compare every policy field except the authorized digest addition | D326 |
| K | [DR163](DEFECT_REMEDIATION_PLAN.md#dr163--distinguish-stable-and-candidate-releases) · L2015 | DR162, DR158 | 84 | Distinguish stable and candidate releases | D327, D328 |
| K | [DR164](DEFECT_REMEDIATION_PLAN.md#dr164--verify-examples-and-the-published-changelog-entry) · L2022 | DR163 | 84 | Verify examples and the published changelog entry | D329, D330 |
| K2 | [DR165](DEFECT_REMEDIATION_PLAN.md#dr165--isolate-generated-cargo-inventories) · L2031 | Intake | 85 | Isolate generated Cargo inventories | D331 |
| K2 | [DR166](DEFECT_REMEDIATION_PLAN.md#dr166--preserve-dependency-relationships-and-deterministic-identity) · L2037 | DR165 | 85 | Preserve dependency relationships and deterministic identity | D332, D333, D334 |
