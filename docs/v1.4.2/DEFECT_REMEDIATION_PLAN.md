# Remediating the 513 defects from the December 15 review

**Proposed plan · 0 of 513 closed.** The original audit ran against `5986c1e27`. File and line references below use `origin/release/v1.4.1` at `670fa8cc8e50be5f1aae4fc63472dd8520e6384e`. The worktree's AGENTS.md names that development branch. This plan makes no change to the [release scope](../v1.4.1/PLAN.md), candidate, or publication authority. Recheck the active target before implementation. Preserve the original IDs even if a later head already contains a fix.

## Delivery order

Each batch ends with the listed observable result. Each slice is one independently reviewable PR. Batch numbers identify the review sequence. Use the risk order below and respect slice dependencies. A blocked slice stays open with a recorded reason. Independent slices may proceed in separate worktrees where their claims and test load permit.

| Batch | Slice claims in order | Audit IDs | Exit condition |
|---|---|---|---|
| 1. Protect stored state | DR01, DR02, DR03 | 1, 2, 13, 3 | Invalid inputs preserve state. The example owns only what it creates in both CLI launch modes. |
| 2. Apply patches correctly | DR04 | 4, 5, 7, 8 | Exact file bytes and hunk counts agree, or the original file survives intact. |
| 3. Restore qualification integrity | DR05 | 6 | A contaminated T4 result cannot supply passing evidence. |
| 4. Enforce usage budgets | DR06 | 9, 10 | Both limit scopes handle cache accounting and missing prices consistently. |
| 5. Correct scheduling and trigger reporting | DR07, DR08 | 11, 12 | Sparse valid dates are reachable and examples never report an earlier job. |
| 6. Preserve user work in Git and recovery | DR09, DR10, DR11 | 14, 15, 16, 17, 21 | A scoped commit and a revert leave unrelated bytes and index entries intact. |
| 7. Correct composite actions | DR12 | 18, 19 | Failures publish outputs and repeated steps own separate evidence. |
| 8. Bound diff computation | DR13 | 20 | Diff generation stays within a tested memory budget. |
| 9. Make search results reliable | DR14, DR15, DR16 | 22, 23, 24, 25, 26, 27, 28 | Glob, substring and declaration searches agree with independent fixtures. |
| 10. Preserve literal diff content | DR17 | 29 | A literal truncation marker remains visible in review. |
| 11. Repair legacy benchmark evaluation | DR18, DR19, DR20 | 30, 31, 32, 33, 34, 35 | Run only on the requested isolated base. Require real test evidence and a complete candidate diff. |
| 12. Preserve provider completion semantics | DR21, DR22 | 36, 37, 38 | Only complete answers are treated as ordinary successful responses. |
| 13. Repair CI test accounting | DR23, DR24 | 39, 40 | All failing workers and maintained evaluation tests contribute to the reported evidence. |
| 14. Parse capacity feedback accurately | DR25 | 41 | A rejected request never shrinks the budget to a numeric prefix or the request size. |
| 15. Report Git diffs faithfully | DR26, DR27 | 42, 43, 44, 45 | Working and base reviews include every changed path with accurate status and whitespace. |
| 16. Coordinate install and recovery | DR28, DR29 | 50, 54, 51, 53 | Every launcher writer respects exclusive ownership. A recovered installation can be removed safely. |
| 17. Make installation repeatable | DR30, DR31 | 46, 48, 49, 47, 52 | Shells resolve the selected launcher. Verification messages match checks performed and managed packages pass uninstall preflight. |
| 18. Compare release versions exactly | DR32 | 55 | Valid tags order correctly and malformed tags cannot drive upgrades. |
| 19. Bind packages to build inputs | DR33, DR34, DR35 | 59, 60, 56, 58, 57, 61 | Staged binaries match target and build output. Manifests, checksums and formula metadata describe the archive. |
| 20. Isolate SDK turn events | DR36, DR37 | 62, 63, 67, 68 | A stream contains only the requested turn. Broken frames or missing result fields produce a typed failure. |
| 21. Settle SDK cancellation and results | DR38, DR39 | 64, 65, 66 | Closing an iterator requests cancellation immediately and at most once. Results reflect the connected session. |
| 22. Make batch commands consistent | DR40, DR41 | 69, 70, 71 | Paused batches can be cancelled without dispatch. Validated identifiers and discovery settings match execution. |
| 23. Preserve job evidence and resume outcomes | DR42, DR43, DR44 | 74, 75, 76, 77, 72, 73 | Every resume has its own outcome. Receipts survive interruption and reflect the correct checks. Both log readers preserve Unicode. |
| 24. Preserve schedule identity and timing | DR45, DR46, DR47 | 81, 79, 78, 80, 82, 83 | One active job per schedule, current receipts after resume, and accurate timing through long gaps and bounded runs. |
| 25. Preserve MCP delivery and connection lifetime | DR48, DR49 | 84, 85, 86, 103, 87, 88, 89, 95, 102 | Accept only the matching reply, never replay an uncertain effect and release every owned transport. |
| 26. Preserve MCP discovery and routing | DR50, DR51 | 90, 91, 94, 92, 93 | Complete listings and reads reach the selected server without ambiguous dispatch. |
| 27. Preserve ACP turn evidence | DR52, DR53 | 96, 97, 98 | Every accepted turn owns a distinct receipt and shutdown drains opening sessions. |
| 28. Report language server state accurately | DR54, DR55 | 99, 100, 101 | Outstanding progress blocks readiness and bounded results preserve distinct locations and severity order. |
| 29. Preserve file identity | DR56 | 104, 105 | A delete affects only the named entry or fails without mutation. |
| 30. Preserve edit and patch bytes | DR57, DR58, DR59 | 106, 107, 108, 109, 110, 111 | Only unambiguous edits succeed, and untouched bytes survive. |
| 31. Report native repository state and timestamps | DR60, DR61 | 112, 113, 114, 116, 115 | Git status agrees with porcelain and timestamp fields parse as advertised. |
| 32. Preserve command outcomes and output | DR62, DR63 | 117, 118, 119, 120, 121 | A timeout or failed command stays a failure throughout tracking, with faithful exit status and output. |
| 33. Own background service lifetime | DR64, DR65 | 122, 123, 124, 125, 126 | Successful registration represents a live service and failed startup cannot displace a healthy service. |
| 34. Establish what actually ran | DR66, DR67, DR68 | 127, 128, 129, 130, 131, 132, 133 | Only executed tests support the claimed scope. Supported runners receive usable commands. |
| 35. Preserve verifier lifecycle and results | DR69, DR70 | 134, 135, 136, 137, 138, 139, 140 | Verification ends with the correct status, deadline, cleanup and attribution. |
| 36. Keep verification records consistent | DR71, DR72 | 141, 142 | Timeout status and mandatory checks agree across attempts, validation checks and reusable evidence. |
| 37. Respect startup and restart boundaries | DR73, DR74 | 143, 144, 145, 146, 147 | Only the confirmed draft is sent, the new session is ready first, and queued quit exits. |
| 38. Preserve terminal draft content | DR75, DR76 | 148, 149, 150, 151 | Cursor edits respect graphemes and only intentional paste references expand. Multiline input cannot become a quit request. |
| 39. Restore returned messages exactly once | DR77 | 152, 153, 154 | A refusal or cancelled steering message restores only its own complete draft. |
| 40. Keep inspector input in focus | DR78, DR79 | 155, 156, 157 | Keyboard routing agrees across single events, bursts and window sizes. |
| 41. Show current review evidence | DR80, DR81 | 158, 159, 160 | Inspector selections open the intended change and prior sidecar results are retired. |
| 42. Preserve dashboard activity and launch paths | DR82, DR83 | 161, 162, 163, 164 | The REPL viewer starts from an isolated build and reports only changes that ran. |
| 43. Keep snapshot evidence reachable | DR84 | 165, 166, 167 | The current milestone and both ends of the selected detail remain accessible after resize. |
| 44. Bind both ends of a task merge | DR85 | 168, 169, 170 | The checked source and selected destination stay attached to their recorded branches across resume. |
| 45. Preserve existing Git state | DR86, DR87 | 171, 172, 173 | Refusal leaves destination files, prior operations and the source index intact. |
| 46. Limit task cleanup to owned state | DR88, DR89 | 174, 175, 176, 177, 178 | Locked and unavailable work survives. Inventory and cleanup results agree with Git. |
| 47. Preserve fork contents and history boundaries | DR90, DR91 | 179, 180, 181, 182, 183 | Copies preserve bytes and index semantics. Every retained exchange and compaction belongs to the chosen prefix. |
| 48. Require evidence before removing a named worktree | DR92, DR93 | 184, 185, 186, 187, 188 | Prune and remove keep distinct edits, active operations and speculative worktrees. |
| 49. Preserve named merge inputs | DR94, DR95 | 189, 190, 191, 192 | The result carries the intended edits and preserves staged work. Both checkouts are still the selected ones. |
| 50. Reopen and populate the right checkout | DR96, DR97 | 193, 194, 195 | Recreated branches start with current settings, switches return live paths and copy previews match the result. |
| 51. Restore and retain the selected session | DR98, DR99, DR100 | 196, 197, 198, 199, 200, 201 | Resume uses the bound checkout and preserves identity, pins, plan and outstanding operations through a second save. |
| 52. Select current validation evidence on recovery | DR101 | 202, 203, 204 | Active evidence belongs to the resumed task and its current candidate, including after another checkpoint. |
| 53. Resolve sessions from the live store | DR102, DR103 | 205, 206, 207, 208, 209 | Latest, exact and prefix lookup agree with the selected workspace and current envelopes after cache loss or restoration. |
| 54. Separate records from metadata and surface read failures | DR104, DR105 | 210, 211, 212, 213 | Accepted IDs round-trip, auxiliary files stay out of task lists and unavailable state is distinguishable from absence. |
| 55. Protect the resumed session during daily cleanup | DR106, DR107 | 214, 215, 216, 217, 218 | Cleanup preserves the active record, honors explicit acknowledgement and runs within its startup budget. |
| 56. Make cleanup scope and results explicit | DR108, DR109 | 219, 220, 221, 222 | The selected state directory and preview determine the actual operation. Skips are visible. |
| 57. Retain whole session records | DR110, DR111 | 223, 224, 225, 226 | An unreadable pin prevents collection. Session artifacts and index entries follow the correct envelope. |
| 58. Keep review evidence attached to its owner | DR112 | 227, 228 | A different session or workspace cannot inherit another file baseline. |
| 59. Collect and replay flight logs accurately | DR113, DR114, DR115 | 229, 230, 231, 232, 233, 234 | Collection checks for new events and replay distinguishes successful, failed and incomplete recordings. |
| 60. Preserve workspace state on rollback | DR116, DR117 | 235, 236, 237, 238, 239, 240 | Restore the intended checkpoint with separate staged and working content and no loss of ignored files. |
| 61. Show what rollback will change | DR118 | 241, 242 | Compare all captured files within the chosen workspace. |
| 62. Reconcile checkpoint storage | DR119, DR120 | 243, 244, 245, 246, 247 | Resolve each ref, snapshot and manifest together and report partial cleanup. |
| 63. Recover approved batches exactly once | DR121, DR122 | 248, 249, 250 | Only admitted work can run. Replaying a decision returns its existing result. |
| 64. Validate and inspect batch plans | DR123, DR124, DR125 | 251, 252, 253, 254, 255 | Saved checks fit the runner, inspection stays local and operators can read every approval field. |
| 65. Report batch outcomes consistently | DR126, DR127 | 256, 257, 258 | Failed checks and decision requirements remain visible on both interactive surfaces. |
| 66. Consume decisions once and preserve reviewer independence | DR128, DR129 | 259, 260, 261, 262 | A resolved option cannot affect the operation again. Review uses a distinct model even after restart. |
| 67. Respect wait and resource windows | DR130, DR131 | 263, 264, 265, 266 | Operator deadlines and provider limits both survive revalidation. |
| 68. Route using current capacity and preference | DR132, DR133 | 267, 268 | Updated catalog data and remaining qualified slots determine each assignment. |
| 69. Make operation validation predictive | DR134, DR135 | 269, 270, 271, 272, 273, 274 | Offline validation and execution agree on structural errors and resource identity. |
| 70. Retain driver and decision state across restarts | DR136, DR137 | 275, 276, 277 | A clean wait survives process exit. Unresolved decisions and active drivers prevent further dispatch. |
| 71. Recover completed work at the right stage | DR138, DR139 | 278, 279, 280 | A queued candidate resumes at integration and an integrated candidate recovers with its verification evidence. |
| 72. Respect goal lifecycle during operation resume | DR140 | 281, 282 | Cancelled goals stay terminal and automatic selection excludes intentionally paused work. |
| 73. Preserve goal evidence and operator choices | DR141, DR142 | 283, 284, 285, 286 | Goal clients agree on the acceptance verdict and reading status preserves accepted scope. |
| 74. Make worker startup cancellable | DR143, DR144 | 287, 288, 289, 290 | Cancelled requests stay off the wire and only valid replies confirm work. |
| 75. Bind file changes to observed versions | DR145, DR146 | 291, 292, 293, 294, 295, 296, 297 | A peer edit survives metadata lookups, failed reads, races and repeated deletion. |
| 76. Reconcile uncertain mutations | DR147, DR148 | 298, 299, 300 | Retry evidence proves the intended edit and prevents duplicate application. |
| 77. Return accurate file pages | DR149, DR150 | 301, 302, 303, 304, 305 | Adjacent pages preserve text and coordinates, invalid requests are explicit and growth stays bounded. |
| 78. Invalidate stale read results | DR151, DR152 | 306, 307, 308, 309, 310 | A changed input or a different shell target can be observed again. |
| 79. Recover missed observations | DR153, DR154 | 311, 312, 313, 314, 315 | Failed reads can retry and folded results remain visibly incomplete within budget. |
| 80. Protect existing installations | DR155, DR156 | 316, 317 | Existing user files survive installation and a failed replacement leaves a working launcher. |
| 81. Check all synchronized versions | DR157, DR158 | 318, 319, 320, 321 | A stable promotion requires every component to report the requested version. |
| 82. Bind packaging and smoke tests to the release | DR159, DR160 | 322, 323, 335 | Build labels match source, runtime and checked platform requirements. |
| 83. Align compatibility checks | DR161, DR162 | 324, 325, 326 | Publisher, installer and updater agree on platform, schema and archive identity. |
| 84. Validate post-release documentation | DR163, DR164 | 327, 328, 329, 330 | Stable status, examples and changelog match the published release. |
| 85. Preserve SBOM inputs and dependency evidence | DR165, DR166 | 331, 332, 333, 334 | Generation preserves unrelated files, retained edges and distinct inventory identities. |
| 86. Verify SDK reply identity and contents | DR167, DR168 | 336, 337, 338, 339 | A request resolves only for the requested session and a usable response. |
| 87. Confine cancellation to the intended operation | DR169, DR170 | 340, 341, 342 | A stale choice or signal cannot cancel another turn and startup abort leaves no child. |
| 88. Settle child and pipe lifetimes separately | DR171, DR172 | 343, 344, 345, 346 | Pipe loss settles waiting calls and child exit preserves final replies. |
| 89. Finish queued work and isolate usage | DR173, DR174 | 347, 348, 349 | Every waiting operator gets an outcome and concurrent sessions report their own usage. |
| 90. Verify complete ACP replay | DR175, DR176 | 350, 351, 352, 353, 354 | Replay preserves retained messages and reports one correct outcome per tool call or refuses before emitting updates. |
| 91. Isolate provider requests | DR177, DR178 | 355, 356, 357, 358 | Each dispatch owns its reservation and evidence through completion, denial or retry. |
| 92. Validate spending inputs | DR179, DR180 | 359, 360, 361, 362 | Invalid limits are visible, usage cannot subtract spend and incomplete reports preserve uncertainty. |
| 93. Validate model refreshes | DR181, DR182 | 363, 364, 365, 366 | Every counted model has one consistent lookup and rejected refreshes preserve the usable cache and release resources. |
| 94. Preserve picker destinations | DR183, DR184 | 367, 368, 369, 370 | Listing and selecting a model agree on the provider, endpoint and usable connection. |
| 95. Align model discovery and startup | DR185, DR186 | 371, 372, 373, 374, 375, 376 | Validated catalogs, automatic selection and doctor agree on eligible models and explicit choices. |
| 96. Keep endpoint setup reversible | DR187, DR188 | 377, 378, 379, 380 | Only the current verified setup can commit a listed model. Abandoning it restores the prior destination. |
| 97. End metadata work and isolate provider tests | DR189, DR190 | 381, 382, 383, 384 | Deadlines cancel reads, and test servers close on both successful and failed setup. |
| 98. Diagnose the active state store | DR191, DR192 | 385, 386, 387, 388, 389, 390, 391 | Doctor reports actual scan coverage and detects records the loader would reject without changing them. |
| 99. Explain configuration accurately | DR193, DR194 | 392, 393, 394 | File checks agree with the loaders and configuration sources explain the selected values. |
| 100. Honor diagnostic cancellation | DR195, DR196 | 395, 396, 397 | Cancelled diagnostics start no new checks and confirmation ends promptly on interruption. |
| 101. Verify each repair once | DR197, DR198 | 398, 399, 400 | Verification costs no second inference and each result reflects evidence for its own target. |
| 102. Control runner recovery | DR199, DR200 | 401, 402, 403 | Restart honors concurrency and pending stops. Failed startup releases ownership. |
| 103. Preserve stop reasons and log limits | DR201, DR202 | 404, 405, 406, 407 | The original stop reason survives restart and repeated requests. Log limits hold across attempts and long uptimes. |
| 104. Prove job completion and receipt identity | DR203, DR204 | 408, 409, 410, 411 | Completion covers the submitted work and the receipt and CLI agree with the job. |
| 105. Keep runner records readable and consistent | DR205, DR206 | 412, 413, 414 | Every accepted job can finish within the storage contract and every submitted request has one consistent disposition. |
| 106. Restore file watches after directory and resource changes | DR207, DR208 | 415, 416, 417, 418 | Repeated replacement and capacity recovery restore delivery within the existing directory limits. |
| 107. Match paths and batch changes by arrival | DR209, DR210 | 419, 420, 421 | Clock corrections cannot stall delivery, matching follows the glob contract and busy edits never launch later jobs. |
| 108. Count trigger outcomes before admission | DR211, DR212 | 422, 423, 424, 425 | The next decision reflects the latest attempt and identifies the correct reason for quarantine across restart. |
| 109. Preserve approvals and limiter history | DR213, DR214 | 426, 427, 428, 429 | Every successful write reloads with its history intact. Failed updates leave the prior state usable. |
| 110. Keep active records and operator requests through restart | DR215, DR216 | 430, 431, 432, 433 | Retain active outcomes and apply each confirmed request durably, with executable recovery guidance. |
| 111. Report current trigger eligibility | DR217, DR218 | 434, 435, 436, 437 | Exit status agrees with known refusals and historical observations are clearly identified. |
| 112. Match dry runs to runner decisions | DR219, DR220 | 438, 439, 440 | The same saved state and paths predict the same admission and path payload without side effects. |
| 113. Verify operation worktree ownership | DR221, DR222 | 441, 442, 443, 444 | Only the expected worktree and branch can be reused or changed. Unrelated registrations survive. |
| 114. Preserve local work and unit identities | DR223, DR224 | 445, 446, 447, 448 | New files survive freeze and cleanup, ignored collisions stop before merge and accepted IDs round-trip. |
| 115. Review the full candidate consistently | DR225, DR226 | 449, 450 | The reviewed delta covers every unit commit and is reproducible across Git display settings. |
| 116. Preserve merge evidence through recovery | DR227, DR228 | 451, 452, 453 | Receipts preserve exact paths and ownership. Mechanical failures remain distinguishable from conflicts. |
| 117. Count actual test execution across commands and reports | DR229, DR230 | 454, 455 | Supported command variants agree on skipped tests and independent reports contribute in any order. |
| 118. Run batch checks at their intended stage | DR231, DR232 | 456, 457 | Independent candidates satisfy their own obligations and the complete integration satisfies every final obligation. |
| 119. Preserve frozen candidate integrity and checkout ownership | DR233, DR234 | 458, 459 | Evidence describes the original files and setup failures leave existing worktrees intact. |
| 120. Reconcile quality decisions and inspection | DR235, DR236 | 460, 461, 462, 463 | Persisted attempts and decisions agree with eligibility, text status and JSON inspection after reload. |
| 121. Preserve archive records and select committed history | DR237, DR238 | 464, 465, 466, 467 | Reopened archives retain committed messages and exports disclose gaps. |
| 122. Preserve audit evidence through export and verification | DR239, DR240, DR241 | 468, 469, 470, 471, 472 | Source gaps, receipt validity, stored links and publication outcomes remain visible. |
| 123. Account for bytes written across persistence and diagnostics | DR242, DR243 | 473, 474, 475, 476, 477 | A short write either completes or reaches the responsible caller as a failure. |
| 124. Preserve validation output and operator intent | DR244, DR245 | 478, 479, 480, 481, 482 | Pages drain completely and authorized retries retain exact command identity. |
| 125. Reconcile validation results before claiming success | DR246, DR247 | 483, 484, 485, 486 | Invalid exit records, interruptions and recovery failures remain visible. |
| 126. Bind completion to outstanding obligations | DR248, DR249 | 487, 488, 489, 490 | Required checks survive retention and optional outcomes produce coherent reports. |
| 127. Require meaningful evidence of workspace freshness | DR250, DR251 | 491, 492, 493, 494 | Workspace changes and scan failures have consistent effects across all readers. |
| 128. Enforce outstanding review and validation obligations | DR252, DR253 | 495, 496, 497, 498, 499, 500 | Review, decisions and required checks agree with the completion handler. |
| 129. Preserve requirement identity and evidence | DR254, DR255 | 501, 502, 503, 504 | Only valid entries change scope and only applicable evidence or explicit acceptance satisfies constraints. |
| 130. Bind corrections to the right attempts | DR256, DR257 | 505, 506, 507, 508, 509, 510 | Retry limits and resolution remain accurate after reruns, trimming and restart. |
| 131. Ask about the intended steering changes | DR258, DR259 | 511, 512, 513 | Confirmations match every explicit target and exclude quoted examples. |

## Audit coverage and execution priorities

This is an active audit. D01–D13 came from the original review. D14–D82 were added after checking the release worktree at the SHA above. The totals count distinct remediation contracts, not every failing input. **199 high, 284 medium and 30 low**. D20 includes a calculated upper-bound example. D36–D38 use local fixtures. No release, installed artifact or live provider is qualified by these results.

1. Protect user data and candidate isolation first. Prioritize DR237 followed by DR238 and DR242 for data preservation. Run DR239 before relying on bundle verdicts, then DR240 and DR241. DR243 follows DR242. After DR244–DR245, prioritize DR246–DR247 and DR248–DR251 before relying on completion reports. Run DR252–DR255 before accepting a completion through the handler. Pair DR256–DR257 with the retention work in DR248. DR258–DR259 follow DR254. Pair DR234 with DR221 before other operation cleanup work. After DR228 run DR229–DR233 in sequence, then DR235–DR236. Prioritize DR221–DR223 for checkout safety. Serialize DR224–DR228 after them and coordinate with DR137–DR138 before editing operation_git.ts. Prioritize DR213 independently. Follow DR212 with DR214–DR220 in order. Prove state recovery before relying on CLI status or preview results. Run DR207–DR212 in order after DR206. Serialize edits to trigger_firer.ts and settle persisted outcome compatibility before changing quarantine accounting. Run DR199–DR206 sequentially after DR42–DR45. Serialize job_runner.ts changes and review durable record compatibility before rollout. Schedule DR191–DR198 sequentially after DR190. Coordinate DR191 with D219 and reserve doctor.ts for one slice at a time. Follow DR182 with DR183–DR190 in order. Serialize the provider connection and picker changes with other sidecar and TUI edits. Run DR177–DR182 in sequence after DR06 and serialize shared client and ledger edits with DR174. Follow DR39 with DR167–DR172 in order. Run DR173–DR175 in sequence after DR39, serializing sidecar and ACP changes with earlier slices. Run DR176 after DR175 and DR154. Run DR155 and DR156 in order after DR31. Prioritize DR157 and DR165 independently, then DR158 after DR157 and DR32, and DR166 after DR165. Start DR143 then DR144. Run DR145 after both DR144 and DR56, followed by DR146–DR148 in order. After DR40–DR41, prioritize DR121 to prevent duplicate execution. Prioritize DR128–DR129 after DR121. Continue through DR130–DR135 in order. Prioritize DR136 after DR128 and DR137 after both DR130 and DR136. Run DR138–DR142 in sequence after DR137, serializing shared files with DR131–DR135. Run DR122–DR127 after DR121 where claims permit. Run DR116–DR120 serially after DR01, starting with restore safety. Start the shared worktree changes DR85–DR90 in sequence. Start DR92–DR95 in sequence for named worktrees. DR96 follows DR93. DR97 follows DR90. DR91 follows DR85 and can run alongside DR86–DR90 where claims permit. Run DR98–DR100 after DR85 and DR91. Follow with DR101 and DR102 in separate claims, then DR103 after DR102, DR104 after DR101 and DR103, and DR105 last. Prioritize DR106–DR109 in that order, then DR110–DR111 and DR113–DR115, respecting the dependencies below. Schedule DR112 after DR110. Serialize each agent.ts change with any other agent.ts slice. Start DR56 and DR60 for file identity and native Git status. Start batches 1, 6, 11 and 16, with DR09 after DR01. Start DR42 and DR43 here to preserve job evidence, then DR45 for schedule overlap. For the terminal start DR73–DR74, then DR78–DR79 to prevent unintended sends and restore cancellation. Start DR75 independently. Finish DR76–DR77 before DR80–DR81. Run batches 42–43 after DR81. Start DR62 and DR63 in separate files, then DR64–DR65. Run the shared tester changes DR66–DR70 serially, followed by batch 36. Require batches 32–36 before relying on command and verification records for acceptance. Do not depend on the legacy evaluator for acceptance.
2. Run DR159 after DR34 and DR158, then DR160 and DR161 after DR159 and DR156, followed by DR162. Run DR163 then DR164 after DR158. Run DR149 then DR150 after DR145. Run DR151–DR154 serially after DR149, coordinating agent.ts with the other slices. Prioritize DR48–DR51 for delivery and routing, DR52–DR53 for receipt integrity and DR54–DR55 for readiness. Serialize changes to each shared file. Correct SDK event routing and cancellation in batches 20 and 21. Correct editing and review evidence in batches 2, 8, 10, 15 and 30. Run DR56, DR57, DR58, DR04 and DR59 in that order, then DR61 after DR60 also lands. In parallel where claims allow, repair scoring and CI evidence in batches 3, 7 and 13. Apply DR23 and DR24 before using the combined suite as final evidence.
3. Resolve budget and provider handling in batches 4, 12 and 14, then scheduling, search and batch execution in batches 5, 9 and 22. Finish DR44 after the other job changes and DR46–DR47 after DR45. Complete batches 17–19 before installed qualification. This sequence prioritizes confirmed impact. It does not waive any ID.

| Area | Evidence from the extended audit | Still to examine |
|---|---|---|
| Git and review | Real disposable commits, status, index, review snapshots, revert bytes and bounded diff instrumentation, task merges, discard, locked checkouts, task inventory, session forks, named worktree merge, removal, pruning, recreation, ignored file copies bound interactive restore, checkpoint selection, restore, diff and failed publication and pruning | Independent multi-process races, platform-specific layouts and end-to-end session recovery |
| Rust and TUI | File pagination, range handling, batch growth, worker startup, cancellation during hello, response handling, stale writes, deletes, uncertain retries, fresh worker search calls, isolated compilation of the shared diff parser, native Git status and diff round trips, file identity, edit matching, patch serialization, timestamps, command output, PTY status, cancellation background service cleanup, terminal startup, composer, returned steering, inspector focus, review navigation and snapshot mode | Remaining file operations, terminal markdown, model picker, worker restart and shutdown races and platform-specific behavior |
| CLI and integrations | Duplicate read invalidation, shell read attribution, folded output, legacy eval harness, local provider fixtures, capacity helper, extracted Action scripts and two-worker failure logs, SDK streams, reply validation, process and pipe lifetimes, usage attribution, steering shutdown, complete history replay, batch validation and cancellation, approved plan recovery, review dispatch, verifier translation, sidecar inspection, durable scheduler decisions, provider windows, discovery refresh, operation validation, driver recovery, integration cancellation, goal verdicts and ledger folding, job logs, receipts, concurrent resume and scheduled delivery, MCP HTTP and stdio, ACP receipt and shutdown races, LSP progress and result limits, session indexes, resume errors, interactive progress saves, candidate recovery, cleanup scope, daily collection and flight replay | Agent continuation, remaining SDK integration paths, MCP WebSocket delivery, ACP cancellation, real language servers, other provider adapters, multi-process batch recovery, multi-unit integration retries, worker lifecycle |
| Evaluation and CI | T4 synthetic score controls, test inventory and direct execution of eleven omitted tests, verifier discovery, selection, counts, deadline handling, type checks and attempt history | Versioned dataset pipeline, evaluator adapters, remaining workflow and release automation |
| Distribution and supporting material | Offline installation, replacement failures, release checks, compatibility metadata, documentation pins, SBOM filtering, shell lookup, upgrade locking, rollback, uninstall, version comparison, package staging and formula rendering | Full package builds on each platform, remaining upgrade transitions, other scripts, examples, experiments and documentation contracts |

D46–D55 use disposable Linux prefixes, local launcher and archive fixtures or direct TypeScript calls. On Node 24.11.1 the first test run lacked cli/dist/index.js. After `node_modules/.bin/tsc -p tsconfig.json` succeeded in the isolated CLI copy, `node --import tsx --test test/uninstall.test.ts test/install_policy.test.ts` passed all 16 existing tests. A first packaging test run lacked the root LICENSE in the disposable copy. After restoring that tracked input and running `npm --prefix cli run build`, the combined run of those two files plus `test/multiplatform_packaging.test.ts` passed 23 of 23 with no skips. D56–D58 exercise individual pipelines or commands. D59–D61 are source comparisons. No full platform archive was built in this pass.

D62–D77 use the same isolated Node 24 build. In-memory sidecar streams exercised both client layers. A temporary operation store and detached runner root kept all job probes local. D71 is based on source inspection. D73 exposed the compiled log writer only in a temporary copy. The initial job test copy lacked protocol schema files. After restoring docs/protocol from the reviewed commit, the following runs passed 73 and 19 existing tests respectively, with zero skips. These baseline runs do not include the new regressions.

```sh
(cd cli && node --import tsx --test test/{nexus_client_turns,batch_spec,batch_plan_command,batch_lifecycle}.test.ts)
(cd cli && node --import tsx --test test/{background_cli,runner_store,job_receipt_schema}.test.ts)
```

D78–D82 used disposable schedule records, injected times, stand-in workers and the compiled CLI. The three existing schedule test files passed 41 tests. During review the release branch advanced to `67706543c6b4d223d85d2f83f0367d26a19bd6c7`. The only changes from the audit base were in shellTitle at `cli/src/protocol.ts:566–569` and its title tests. The cited earlier lines remain unchanged. On this newer commit, the D62–D68 probes still reproduced and D83 was observed using the CLI in a temporary Git repository.

A fresh source copy at the newer commit passed `npm --prefix cli run build` and the following command from cli on Node 24.11.1, with 137 passing and zero skips. This combined count includes the earlier test selections. Dependencies came from the available local installation. The isolated debug core came from the audit base, with no core changes between commits. The new regressions are proposed work, separate from these test counts.

```sh
node --import tsx --test --test-concurrency=3 test/{nexus_client_turns,batch_spec,batch_plan_command,batch_lifecycle,background_cli,runner_store,job_receipt_schema,schedule,schedule_engine,schedule_store,tui_titles}.test.ts
```

D84–D103 were checked on the newer commit. D94 is a source comparison. The other checks used local HTTP, synthetic replies, child processes, injected managers, a controlled ACP sidecar or the scripted language server. The first test selection initially lacked fixture files in the temporary copy. Restoring the tracked fake LSP scripts from the same commit resolved setup. With disposable HOME and XDG paths, these two selections passed 157 and 57 existing tests respectively on Node 24.11.1 with zero skips. These tests do not cover every new reproduction.

```sh
node --import tsx --test --test-concurrency=3 test/{mcp,mcp_http_delivery,acp_jsonrpc,acp_mapping,acp_validate,lsp_positions,lsp_roots,lsp_shape,lsp_freshness,lsp_progress,lsp_readiness}.test.ts
node --import tsx --test --test-concurrency=2 test/{acp_stdio,acp_review_fixes,lsp_honesty,lsp_characterization}.test.ts
```

D104–D116 used the audit base debug worker in files-only mode with disposable local files and Git repositories on Linux. These checks measure direct worker behavior. CLI reachability and platform differences require separate verification. With an isolated target directory and disposable HOME, `cargo test --locked --offline --manifest-path core/Cargo.toml --lib --bin harness-core -- file_ops:: git_ops::` passed 34 library and 3 binary tests. Another 33 binary tests were filtered out.

D117–D142 used the same debug core and the newer CLI source. D117–D118 used actual RPC results with the tracker and summary functions. D119–D126 used the native RPC worker, with additional bridge checks for stale services. D127–D128 reproduced on both Node 22.22.2 and 24.11.1 with a marker written only by the product test body. D129–D133 used real local unittest, TAP, pytest and npm output. D134–D137 used temporary verifier commands. D138–D141 used controlled adapter or pipeline inputs. D142 used a temporary Git project and a local scripted gateway. After completion was refused the fixture returned its scripted HTTP 500. A clean type annotation completed successfully. No live inference was used.

The Rust selection passed 21 tests with 15 filtered out. On Node 24.11.1 the two CLI selections passed 14 and 49 tests with zero skips. On Node 22.22.2 the combined selection passed all 63 with zero skips using test concurrency 2. The existing tests passed alongside separate defect reproductions. Use isolated HOME, XDG and Cargo target directories, point NEXUS_CORE_BIN at the matching worker and run the Node commands from cli.

```sh
cargo test --locked --offline --manifest-path core/Cargo.toml --bin harness-core -- runner:: --test-threads=1
node --import tsx --test --test-concurrency=1 test/{process_bounds_and_services,rpc_worker_timeout,rpc_worker_utf8_chunking}.test.ts
node --import tsx --test --test-concurrency=1 test/{execution_tracking,tester_discovery,verification_binding,verifier_timeout,protocol}.test.ts
```

D143–D160 used an isolated debug TUI at the audit base. D143, D144, D147, D155 and D157 include actual pseudo-terminal runs with a scripted local sidecar. Other cases used state transitions and rendered frames in a temporary source copy with diagnostic tests. D152 also used the newer CLI event serializer. D153 and D154 are controlled replay and event ordering cases. D160 concerns displayed turn information and does not establish that the worktree gate granted permission. The existing Rust suite passed 456 tests. The selected CLI tests passed 28 with zero skips on Node 24.11.1 using the newer CLI source. These checks cover local behavior only.

```sh
cargo build --locked --offline --manifest-path core/Cargo.toml --bin nexus-tui
cargo test --locked --offline --manifest-path core/Cargo.toml --bin nexus-tui
cd cli
node --import tsx --test --test-concurrency=1 test/{tui_inspector,tui_titles,sidecar_steering_diff,tui_surface_driver_waits}.test.ts
```

D161–D164 used the compiled CLI at `67706543c6b4d223d85d2f83f0367d26a19bd6c7` with controlled messages and a simulated Cargo build in an isolated target. D161 and D162 included full sidecar replay controls. D165–D167 used the Rust test backend in the temporary copy at the audit base. D165 also appeared in plain output from the built viewer. The two selected dashboard tests passed on Node 24.11.1 with `node --import tsx --test --test-concurrency=1 --test-name-pattern="Ratatui|TerminalDashboard" test/app.test.ts`. The diagnostic cases measured the defects independently of these existing tests.

D168–D183 used the compiled CLI at `67706543c6b4d223d85d2f83f0367d26a19bd6c7`. The audited worktree and session files match the plan base. Disposable Git repositories used local commits, a real CandidateTracker with synthetic passing receipts and the agent merge method on controlled bindings. D168 also used the manager with an explicit base. D176 injected a failed discard result. D177 followed the automatic decision in isolation. D179–D181 used the fork manager. D182–D183 used saved sessions and direct reloads. No live agent turn or installed distribution was exercised. The first test invocation lacked the test files in the temporary source archive. After extracting them from the same commit, all 104 selected tests passed on Node 24.11.1 with zero skips.

```sh
cd cli
node --import tsx --test --test-concurrency=1 test/{session_fork,session_fork_start,worktree_checkpoint_lifecycle,recover_worktree_conversation,collaboration_concurrency,candidate,worktrunk_review}.test.ts
```

XERJ returned the explicit fork boundary at OpenCode `packages/schema/src/session-event.ts:193`. Use the boundary as a comparison for DR91. The worktree hits in `packages/app/src/new-session/workspace/controller.test.ts:41` and `packages/protocol/src/groups/worktree.ts:51` described branch selection and protocol routes. Neither established a safe cleanup algorithm. No peer code was copied.

D184–D195 used disposable repositories with Git 2.43.0 and the compiled CLI at `67706543c6b4d223d85d2f83f0367d26a19bd6c7`. The named worktree sources, selected tests and manual were unchanged between the plan base and release head `1d92eefa15cfec08678b42e99bbf0acdfd914aee`. D185, D186 and D191 used existing test callbacks to control ordering. D189–D192 used the same explicit merge waiver as `cli/test/worktrunk_merge.test.ts:38–42` in local fixtures. The observed outcomes do not establish behavior with a signed receipt. The 200 existing tests passed on Node 24.11.1 with zero skips.

```sh
cd cli
node --import tsx --test --test-concurrency=1 test/worktrunk_{copy,core,hidden,merge,review,binding,sibling_layout,receipt}.test.ts
```

The XERJ searches for worktree prune in OpenCode and worktree remove in Goose returned unrelated functions at `packages/gui-extensions/src/terminal/model.ts:46` and `crates/goose/src/gateway/telegram.rs:42`. Neither informed the deletion policy. Base the regression cases on the observed Git state and the local worktree manual.

D196–D213 used the CLI at `67706543c6b4d223d85d2f83f0367d26a19bd6c7`. D196–D201 used a real ApplicationCore, temporary Git repositories, saved sessions, InteractiveRepl construction and sidecar resume and save methods with an event sink. D198 used planRetention only. No operator data was deleted. D202–D204 used generated local receipts and direct task recovery with a controlled computation failure for D204. D205–D213 used disposable state directories, ordinary saves and controlled disk changes. The initial run passed 80 of 81 tests because the temporary archive omitted docs/STATE_COMPATIBILITY.md. Restoring that tracked file from the same commit and rerunning passed all 81 on Node 24.11.1 with no skips.

```sh
cd cli
node --import tsx --test --test-concurrency=1 test/{session_admission,session_archive_bounds,session_durable_fields,session_export_escaping,session_state_v2,state,state_migration,task_state_v2,retention_state_v2}.test.ts
```

The OpenCode XERJ hit at `packages/schema/src/session-id.ts:7` illustrates a dedicated identifier type. Consider that separation for DR104 while retaining Nexus's existing supported identifiers. The hit provided no guidance on index reconciliation.

D214–D234 used throwaway homes, temporary workspaces and the compiled CLI at `67706543c6b4d223d85d2f83f0367d26a19bd6c7`. D214 ran the REPL with a saved model and closed stdin. D215 used a short-lived viewer fixture that recorded invocation. D219 compared two real session stores. D220 used synthetic workspace labels. D222 held the store guard while running CLI child processes. D223 changed permissions on disposable records. D227–D228 used direct tracker edits and verified on-disk revert bytes. D229–D234 used local Git workspaces, real recorder events and controlled incomplete logs. Existing tests passed on Node 24.11.1 in two selections of 37 and 18 with zero skips.

```sh
cd cli
node --import tsx --test --test-concurrency=1 test/{retention,retention_checkpoint_confinement,retention_state_v2}.test.ts
node --import tsx --test --test-concurrency=1 test/{session_diff_review,flight_exclude}.test.ts
```

The XERJ query for session retention cleanup in Goose returned provider cleanup at `crates/goose/src/providers/githubcopilot.rs:233` and `crates/goose-providers/src/databricks_v2.rs:112`. These functions offered no session lifecycle guidance. Use the local retention contract at `docs/v1.0.0/plans/PLAN-08-persistence-hygiene.md:28` and `docs/STATE_COMPATIBILITY.md:68` for the regression tests.

D235–D246 used disposable repositories or directories with throwaway HOME and XDG roots and the compiled CLI at `67706543c6b4d223d85d2f83f0367d26a19bd6c7`. The checkpoint manager, durable file helper, command handlers and checkpoint tests were unchanged through `1d92eefa15cfec08678b42e99bbf0acdfd914aee`. D240 simulated local truncation. D243–D244 injected filesystem errors at rename and removal. D245 temporarily moved the fixture Git directory. D246 moved a ref before pruning. D247 traces the observed manager result through source. With Node 24.11.1, `node --import tsx --test --test-concurrency=1 test/checkpoint_*.test.ts` passed 97 of 97 with no skips. The separate probes expose missing cases. XERJ initially returned HTTP 503 during shutdown. After recovery, the OpenCode write-tree query located a parity fixture at `packages/core/script/snapshot-parity.ts:592`. Use that lead for tree comparisons. The broad restore query returned UI helpers, which provide no evidence for Git recovery semantics.

D248–D258 used the compiled CLI at `67706543c6b4d223d85d2f83f0367d26a19bd6c7`, isolated HOME and XDG roots, disposable Git repositories, local verifiers and injected executors or callback counters. D248 archived only the operation JSON after successful completion. D249 introduced a real edit at the reservation call. D250 archived only the proposal. D255 passed command output through the production event formatter. D258 compared the two read-only predicates. Neither exercised an installed TUI. The relevant batch and runner sources matched `1d92eefa15cfec08678b42e99bbf0acdfd914aee`. On Node 24.11.1, `node --import tsx --test --test-concurrency=1 test/batch_plan*.test.ts` passed 23 of 23, including local provider fixtures. XERJ returned Goose session methods at `crates/goose/src/acp/provider.rs:693` and `crates/goose/src/agents/agent.rs:1491`. Those signatures do not establish durable job admission semantics. Use the local restart and dispatch-count controls for that contract.

D259–D274 used the compiled CLI from `67706543c6b4d223d85d2f83f0367d26a19bd6c7` in isolated temporary homes. The operation, scheduler, resource and validation code reviewed here matched `1d92eefa15cfec08678b42e99bbf0acdfd914aee`. D259–D260 and D262 used the durable store and recorded decisions. D261 and D268 exercised scheduler assignment directly. D263 used the operation runner with a fake clock. D264–D267 used synthetic observations, including an injected endpoint probe and catalog updates. No live provider was contacted. D269–D274 used `node dist/index.js operation validate <fixture> --json` plus direct construction, policy merge, scheduling or store comparisons. XERJ located OpenCode's header helper at `packages/ai/src/route/executor.ts:22`. That helper concerns retry timing and does not define the operator wait limit. Both existing test runs passed on Node 24.11.1 without skips, 86 and 27 tests respectively.

```sh
node --import tsx --test --test-concurrency=1 test/{convergence_scheduler_properties,convergence_scheduling,operation_resource_admission,operation_concurrency}.test.ts
node --import tsx --test --test-concurrency=1 test/{operation_cli_validate,operation_schema}.test.ts
```

D275–D286 used Node 24.11.1, throwaway HOME and XDG directories and the compiled CLI from `67706543c6b4d223d85d2f83f0367d26a19bd6c7`. The reviewed runtime files matched release head `6716f6c02fd9dae8000be2d93d8277e88afdbcae`. D275 recorded a live fixture child without the operation lock. D276 seeded a stale identity and also exercised a one-iteration limit. D277 used a real child returning normally and a simulated rate limit. D278–D280 used temporary Git repositories, local executors, fixture reviews and a Git check. A first control with npm test failed because the temporary repository had no test script. The successful control used git rev-parse --is-inside-work-tree. D278–D279 aborted on runner events. D280 reopened a copy of state captured after successful receipt persistence. D281–D282 used empty resource lists and the CLI. D283–D286 used synthetic team and ledger records, including explicit receipt flags. D283 also ran the generic CLI. No real inference or installed qualification was performed. XERJ found Goose's interrupted response test at `crates/goose-agent/tests/cancellation.rs:237` and finalization at `crates/goose-agent/src/tool.rs:312`. Use the distinction between a saved response and unfinished work when specifying cancellation. The existing focused suites passed 32 and 30 tests respectively with no skips.

```sh
node --import tsx --test --test-concurrency=1 test/{goal_driver_identity,stale_driver_prepare_override,operation_verification_recovery,v132_01_remaining_crash_recovery}.test.ts
node --import tsx --test --test-concurrency=1 test/{goal_ledger_propagation,goal_pa3_completion,goal_lifecycle,operation_entry_integrity}.test.ts
```

D287–D300 used Node 24.11.1 with disposable HOME and XDG directories. The CLI archive was built from `67706543c6b4d223d85d2f83f0367d26a19bd6c7` and the isolated debug worker from the plan base. The cited runtime files matched release head `6716f6c02fd9dae8000be2d93d8277e88afdbcae`. D287–D290 and D300 used local JSONL worker fixtures. D291–D299 used real native file operations in temporary workspaces. D291 injected a peer change at the response boundary. D298 and D299 set the coordinator’s uncertain marker directly. The ordinary stale overwrite and stale delete controls both refused. D105 also reproduced on a write to a whitespace-padded filename. No live inference ran.

For DR143, `xerj search --prefix opencode "throwIfAborted"` located `packages/util/src/flock.ts:284`. Check cancellation before each attempt, adapting that rule to the point after shared startup. The peer lock implementation does not establish the worker protocol. The following existing suites passed 18/18 and 54/54 respectively. Add the new regression cases before fixing the code.

```sh
node --import tsx --test --test-concurrency=1 test/{engine_handshake,rpc_worker_timeout,rpc_worker_utf8_chunking,worker_stdin_epipe}.test.ts
node --import tsx --test --test-concurrency=1 test/{collaboration_concurrency,worker_isolation,operation_concurrency}.test.ts
```

D301–D315 used disposable HOME and XDG directories for CLI probes, Node 24.11.1 from the same CLI build as D287 and the isolated Rust worker at the plan base. The cited ranges matched release head `6716f6c02fd9dae8000be2d93d8277e88afdbcae`. In run_turn.ts a prior insertion shifted the delivery block by 12 lines. D301–D304 used native RPC. D305 used the extracted read_all_lines helper compiled with rustc 1.95.0 and a deterministic append after measuring an open file. The full concurrent batch was not raced. D306–D308 compared guard decisions with fresh worker output. D309–D310 tested shell identity and recovery directly with scratch files. D311 injected a dispatcher exception. D312 connected the dispatch guard to a native batch via a test adapter. D313–D315 exercised folding and message presence directly. No live model ran.

For DR154, `xerj search --prefix opencode "maxBytes maxLines truncated"` found separate limits and truncation metadata at `packages/core/src/tool-output.ts:23,70`. Adopt the distinction between delivery state and display text. Retain the Nexus character budget unless its unit changes explicitly. The isolated Rust test binary passed 34 file_ops tests. The two CLI commands passed 47 and 1 respectively.

```sh
target/debug/deps/harness_core-ae4a0c6e273e0304 file_ops:: --test-threads=1
node --import tsx --test --test-concurrency=1 test/{observation_identity,repeated_calls}.test.ts
node --import tsx --test --test-concurrency=1 --test-name-pattern=foldVoluminousOutput test/harness.test.ts
```

D316–D335 used temporary HOME and XDG directories and a disposable local checkout of `670fa8cc8e50be5f1aae4fc63472dd8520e6384e` on Linux with Node 24.11.1. The reviewed scripts, workflows and compatibility implementation matched release head `6716f6c02fd9dae8000be2d93d8277e88afdbcae`. The release suite selection passed 67 tests. The installer policy file passed five.

```sh
node --import tsx --test --test-concurrency=1 test/{release_workflow_parity,version_only_diff,compatibility_components,compatibility_legacy,check_doc_versions,multiplatform_packaging}.test.ts
node --import tsx --test --test-concurrency=1 test/install_policy.test.ts
```

D316–D317 used the actual offline installer with disposable checksummed archives, a fixture launcher and temporary prefixes. An initial absolute-path checksum entry was rejected before installation. The successful baseline used a basename entry. D317 injected failure at package move only. D318–D321 and D327–D330 ran the actual checkers on copied manifests and documentation. D319 used two local fixture commits and independently parsed the promoted Cargo.toml. D322–D323 exercised extracted metadata and smoke checks. D324–D326 compared the publisher script and updater functions. The installer comparison for D324 is source evidence. D331 used a failing Cargo stand-in. D332–D334 executed the script’s original Python blocks on synthetic dependency inventories. D335 used simulated binary requirements. No actual release job, cross-platform build, full SBOM merge or publication ran.

For DR158, `xerj search --prefix opencode "semver.valid semver.prerelease semver.compare"` found `services/update/src/index.ts:290`. Separate any explicitly supported channel normalization from syntax validation. Do not import the peer's preview naming rules.

D336–D354 used Node 24.11.1 and temporary HOME and XDG directories in a disposable local checkout of `670fa8cc8e50be5f1aae4fc63472dd8520e6384e`. The first selection passed 123 of 124. The real sidecar task returned NOT_REQUIRED instead of VERIFIED at `cli/test/sidecar_client.test.ts:454–458`. The fixture removes NEXUS_CORE_BIN at `cli/test/sidecar_client.test.ts:419–425`. After staging the same isolated debug worker in that checkout’s core/target/debug directory, the expanded run passed 147 of 147 including that test. Ten targeted replay and reattachment tests also passed.

```sh
node --import tsx --test --test-concurrency=1 test/{sidecar_client,nexus_client_lifecycle,nexus_client_turns,sdk1_client_resume,sdk1b_receipt_verify,sdk1b_session_resume,sdk1b_turn_fields}.test.ts
node --import tsx --test --test-concurrency=1 test/{sidecar_client,nexus_client_lifecycle,nexus_client_turns,sdk1_client_resume,sdk1b_receipt_verify,sdk1b_session_resume,sdk1b_turn_fields,sidecar_compact_queue,sidecar_steering_diff}.test.ts
node --import tsx --test --test-concurrency=1 --test-name-pattern='history|replay|session/load|reconnect|reattach' test/{acp_stdio,acp_mapping,sidecar_socket,sidecar}.test.ts
```

D336–D341 and D343–D346 used the actual SDK with controlled EventEmitter and PassThrough streams. D342 used an owned Node child with a TERM handler, verified by a marker and PID check, then closed explicitly. D347–D349 used SidecarServer with held jobs, injected agent behavior and synthetic usage records. D350–D354 exercised emitHistory in complete mode and historyToReplay directly. The test did not drive the entire ACP transport. Reviewed runtime lines matched release head `6716f6c02fd9dae8000be2d93d8277e88afdbcae`. The later edits to protocol.ts and run_turn.ts were outside the cited ranges.

For DR170 the first two XERJ attempts could not reach the local service. After recovery, `xerj search --prefix opencode "SIGTERM SIGKILL abort"` returned `packages/cli/src/acp/turn.ts:39` and `packages/core/src/persistent-pty/daemon.ts:270`. Separate interrupt acknowledgment from evidence that cleanup finished. Keep the SDK's existing termination intervals.

D355–D366 used Node 24.11.1 at the pinned review commit with throwaway HOME and XDG directories. The five suites in the first command passed 258 tests. The second selection passed 33. These are baseline results. The new observations came from separate fixtures.

```sh
node --import tsx --test --test-concurrency=1 test/{provider_limits,prompt_cache,cloud_providers,provider_robustness,provider_wire_matrix}.test.ts
node --import tsx --test --test-concurrency=1 test/{models_snapshot,models_refresh,openai_chat_characterization}.test.ts
```

D355–D358 and D361 used LocalLlmClient with fetch replaced in memory. D355 and D356 checked third-call admission directly. D358 counted mock POSTs. D359 checked parsing, D360 and D362 used chatUsage and synthetic ledger entries, and D363–D366 used a temporary model cache and injected responses. No provider or catalog service was contacted by these probes.

OpenCode at `packages/ai/src/protocols/anthropic-messages.ts:1166` separates token categories. Use that distinction in DR180 while retaining the cumulative semantics of chat updates. At `packages/desktop/src/main/extension/manager.ts:98` the download path cancels a body rejected by declared size. Apply that cleanup in DR182. Searches for request ownership and model pricing surfaced permission types and migration data, which provide no accounting precedent.

D367–D384 used the pinned checkout, Node 24.11.1 and temporary HOME and XDG directories. The release branch advanced to `c8daa96249dacfdb3176f7619127507c001d9ca2`. The intervening client and protocol edits concern worker error context and shell titles. The measurements remain tied to the original checkout.

```sh
node --import tsx --test --test-concurrency=1 test/{model_picker_session_endpoint,provider_connect,provider_file,providers_catalog,doctor_providers,provider_capabilities}.test.ts
```

The first run reported 65 passes and 13 failures. The provider connection worker remained alive with a listening socket after its last test. The reviewer verified its PID and parent and sent that worker TERM after 92 seconds of worker lifetime. A diagnostic selection with --test-force-exit reproduced three failures covering fallback, key verification and appliance cache isolation. The full selection with DBUS_SESSION_BUS_ADDRESS unset passed 78 of 78 with normal exit. The first failure at `cli/test/provider_connect.test.ts:109` reported a failed libsecret helper. Do not attribute all 13 failures to a single cause. Rerun each under controlled backends.

D367–D374 and D376–D379 used real configuration, picker, setup or doctor paths with fetch replaced in memory and synthetic model lists. Target selection used a recording agent. D370 combines the observed stale recent with Rust source inspection. D375 and D380 are source traces. D381–D382 inspected fetch signals after the caller returned. D383–D384 use the test results and worker observation above. No live inference or installed TUI acceptance was performed.

OpenCode at `packages/tui/src/component/dialog-model.tsx:106` checks recent entries against both provider and model IDs. Retain endpoint identity as well for DR184. The combined timeout and caller signal at `packages/stats/core/src/r2-sql.ts:118` applies to DR189. The test cleanup search returned an unrelated prompt fixture. Use the local listener and subprocess exit as DR190 evidence.

D385–D400 used Node 24.11.1 in a disposable checkout at the pinned commit, temporary HOME and XDG directories and an isolated debug worker. The CLI build passed. The initial six-file run passed 83 of 84. The missing local nexus-tui binary caused a launchability warning at `cli/test/doctor.test.ts:1364–1369`. After supplying the debug TUI binary beside the worker, all 84 passed. This was a fixture prerequisite. The failures described below were observed separately.

```sh
npm run build
node --import tsx --test --test-concurrency=1 test/{doctor,doctor_hooks,doctor_integrator,doctor_providers,doctor_runner,doctor_state_scan}.test.ts
```

D385–D391 compared synthetic directories and records with the diagnostic findings. The deep enumeration fixture contained 5,001 records. D388–D391 compared loader outcomes after diagnosis in the disposable tree. D392–D394 compared diagnostics with configuration and store readers. D395–D396 used pre-aborted signals. D397 used a PTY running the built CLI with a loopback endpoint and a single SIGINT at the confirmation prompt. D398 counted in-memory fetch calls with synthetic completions. D399–D400 changed one fixture's mode or the verification budget during confirmation. No live provider or user state participated.

OpenCode at `packages/cli/src/ui/prompt.ts:7` represents cancellation as a separate prompt outcome. Adopt that distinction for DR196 and verify listener cleanup independently. The session schema and configuration precedence queries returned database metadata and bundler code. Use the actual Nexus loaders as the reference for those checks.

D401–D414 used Node 24.11.1, isolated HOME and XDG directories, the pinned disposable checkout and its built CLI. All 25 selected baseline tests passed with the isolated debug worker and local fixtures.

```sh
node --import tsx --test --test-concurrency=1 test/{runner_store,runner_deadline,runner_reboot,runner_lifecycle,runner_restart_adopt,job_receipt_schema}.test.ts
```

Separate probes used the runner bench in `cli/test/helpers/runner_fixture.ts:177–238` with temporary repositories, real inbox and job files and simulated worker starts and exits. D401–D402 restarted the runner over the same state. D403 forced a metadata write error. D404–D407 used a clock override, sparse logs and controlled worker exits. D408 changed just the operation ID in a result. D409 saved a different completed unit under the expected operation ID using OperationStore. D410 varied consecutive reads. D411–D412 used inconsistent or missing fixture files and the built CLI. D413 crossed the 64 KiB read limit through normal record growth. D414 injected one removal failure after acceptance and restored the filesystem method immediately.

XERJ found a bounded recipe reader in Goose at `crates/goose/src/scheduler/full.rs:35`. Apply the serialized size check to the whole record lifetime in DR205. Queue, cancellation and status searches returned UI or fixture material without a comparable recovery contract. Base restart expectations on the local runner documentation and controlled crash histories.

D415–D425 used the pinned disposable checkout, Node 24.11.1, throwaway HOME and XDG directories and the isolated debug worker. The two baseline runs passed 148 and 52 tests respectively. Run from cli with the same isolation.

```sh
node --import tsx --test --test-concurrency=1 test/{trigger_watch,trigger_paths,trigger_rate_limit,trigger_spec,schedule,schedule_cli,schedule_engine,schedule_missed,schedule_store}.test.ts
node --import tsx --test --test-concurrency=1 test/{trigger_firer,trigger_followups,trigger_runner,trigger_status_cli}.test.ts
```

D415 used Linux fs.watch. D416–D418 and D420 used a controlled watch factory. D419 and D425 exercised the matcher and limiter directly. D421–D424 used temporary repositories, simulated job states and an injected clock in `cli/test/helpers/trigger_fixture.ts:60–115`. These probes are separate from baseline test counts.

XERJ located the OpenCode file watch service at `packages/core/src/filesystem/file-watch.ts:46`. The service declaration alone gives no evidence for directory replacement handling. In `packages/tui/src/util/signal.ts:4` cleanup cancels the timer. Retain explicit shutdown cleanup and the runner's fixed window. Resetting a timer on every edit would postpone delivery under continuous changes. The retry query returned no applicable outcome cursor.

D426–D440 used the pinned disposable checkout with Node 24.11.1, isolated HOME and XDG directories and the isolated debug worker. All 142 tests in this baseline command passed from cli.

```sh
node --import tsx --test --test-concurrency=1 test/{triggers_cli,trigger_status_cli,trigger_trust,trigger_firer,trigger_followups,trigger_rate_limit}.test.ts
```

Separate probes used temporary files and `cli/test/helpers/trigger_fixture.ts:60–115`. D426 injected one open failure and restored the original method. D427 used a generated approval list. D428 used real admission calls. D429 used a synthetic snapshot and the actual state writer and reader. D430 seeded revoked history. D431 interrupted a simulated runner after an injected write error. D432 read the queue before processing. D433–D440 exercised the registered CLI with captured output and exit codes, fixture state and controlled jobs. D439 also checked the same inputs directly against the workspace limiter. D440 compared the submitted fixture prompt with the preview.

XERJ returned a pending tool approval method at Goose `crates/goose/src/agents/state_machine/ops_tool_approval.rs:228`. Its signature does not establish durable acknowledgement behavior. The dry run and status queries returned packaging, CLI and metadata matches without an applicable admission contract. Use the local paired decision tests as the oracle for DR219.

D441–D453 used Node 24.11.1 and Git in disposable repositories with isolated HOME and XDG directories. All 97 selected tests passed in the pinned disposable checkout with the isolated debug worker. Run from cli.

```sh
node --import tsx --test --test-concurrency=1 test/{operation_git,operation_entry_integrity,operation_merged_checks,operation_verification_recovery}.test.ts
```

Independent probes called OperationGit with temporary Git histories patterned on `cli/test/operation_git.test.ts:20–37`. D441–D444 varied sibling availability, branch selection and branch ownership. D445–D446 checked actual file survival. D447–D448 also called validateOperationSpec. D449–D451 compared candidate, review and receipt evidence. D452 simulated interrupted persistence by dropping the integration marker after a real merge and rerunning integration. D453 used a fixture index lock. These direct method probes establish local behavior without a live agent session.

XERJ found OpenCode `packages/core/src/git.ts:886` using explicit rename settings and NUL separation. Adopt those choices for path evidence with local filename tests. The worktree helper at `packages/core/src/git.ts:1338` rediscovers a checkout after creation. Add branch ownership validation for Nexus. Its detached creation example does not establish safe pruning behavior.

D454–D463 used Node 24.11.1 as the harness, the pinned disposable checkout, isolated HOME and XDG directories and the debug worker. The two unmodified baseline runs passed 67 and 44 tests respectively. Run from cli.

```sh
node --import tsx --test --test-concurrency=1 test/{verification_binding,verification_outcome,operation_verifier_admission,operation_merged_checks,verify_command,tester_discovery}.test.ts
node --import tsx --test --test-concurrency=1 test/{quality_gate,quality_disposition,quality_change_schema,batch_plan_execution}.test.ts
```

Separate probes used real local Node and Python test reports. D454 called OperationGit integration and completion directly. D455 paired captured reports. D456 and D457 adapted the disposable parallel fixture at `cli/test/batch_plan_execution.test.ts:135–213` with distinct unit commands and a joint final command in separate runs. Both returned BLOCKED with fixture executors and no provider calls. D458 and D459 called runFrozenCandidateCheck on temporary Git histories. D460 compared validated quality records. D461–D463 used the saved operation, registered status command and public disposition writer. No proposed regression was counted in the baseline.

XERJ located the separate exit-code and signal fields at OpenCode `packages/core/src/pty/pty.ts:6`. Keep that distinction for process completion and verify actual test counts independently. The test summary query returned UI regression tests without a transferable reporter parser. Use the captured local reports for DR230.

**Batches 121–123.** On the pinned source with Node 24, the built debug worker and throwaway HOME and XDG directories, the first audit command passed 44 and failed 19. A pre-existing Git marker above the default temporary fixtures triggered `cli/src/core/git_exclude.ts:193–194`. With a fresh TMPDIR outside that tree, the commands below passed 63/63 and 55/55 respectively. Keep the original run separate.

```sh
node --import tsx --test --test-concurrency=1 test/{audit_bundle,audit_command,audit_export,audit_rotation,audit_schema}.test.ts
node --import tsx --test --test-concurrency=1 test/{session_archive_bounds,durable_continuity,durable_private_writers,durable_unknown_outcome,session_durable_fields}.test.ts
```

D464–D470, D472–D474 and the D206 audit case used separate local probes. D471 is a passing characterization of the defect. Follow-up fault injection reproduced D475–D477. For D468 the 1,024-byte recorder produced 645 bytes across two records. Compare a 10,000-byte copy allowance with the exact first-line length. For D472 inject EIO only once the final manifest exists. No physical power loss was simulated.

XERJ returned the public OpenCode export command at `services/www/src/docs/content/cli/commands.mdx:134` and a session listing test at `packages/app/src/home/sessions/index.test.ts:110` for archive history. Neither establishes compaction selection. Use Nexus record semantics. Borrow explicit schema and field bounds from `packages/desktop/src/main/extension/manifest.ts:26` for receipt validation while retaining Nexus verdicts. The other slice queries are implementation work.

**Batch 123 follow-up and batches 124–127.** On Node 24.11.1 at the pinned head, the following command passed 33/33 with disposable HOME, XDG state and TMPDIR. It does not exercise all new cases.

```sh
node --import tsx --test --test-concurrency=1 test/{verified_task_completion,git_exclude,trace}.test.ts
```

For D475, writing only the separator left the fixture path unignored (git check-ignore exited 1). For D476, the embedded supervisor ran printf with six bytes and a six-byte cap. The log held two bytes, the receipt retained the full digest and no truncation count, and the worker exited zero. For D477, span end returned true for one byte on disk. These simulated short writes ran only in disposable processes.

D478–D486 used stored check fixtures, an isolated Git workspace, captured slash handler arguments and injected recovery errors. D482 combines an observed manager refusal with inspection of the handler's available arguments. D487–D494 used synthetic ledgers, an injected failing candidate reader and actual edits in disposable workspaces. D494 compares the same check through two independent readers. Repeat supervisor tests under Node 22 and 24 during remediation.

XERJ found distinct exit and signal fields in OpenCode `packages/core/src/pty/pty.ts:6`. Preserve the distinction without importing terminal-specific policy. XERJ unavailable for StringDecoder after three minutes without output. Stopped the individual search client and used git grep to locate incremental decoding at `cli/src/protocols/common.ts:112`. File polling also needs an explicit resume cursor. Other reference queries are scheduled per slice.

**Batches 128–131.** On Node 24.11.1 at the pinned source with the debug worker and isolated HOME, XDG state and TMPDIR, these commands passed 73/73 and 79/79. They cover existing controls. Keep separate regression tests for the additional cases.

```sh
node --import tsx --test --test-concurrency=1 test/{verified_task_completion,spine,spine_unknown_outcome,objective_continuation}.test.ts
node --import tsx --test --test-concurrency=1 test/{si4_invariants,si3_steering_conflict,vc9_steering_conflict,compaction_ledger_invariant,goal_ledger_propagation}.test.ts
```

D495–D497 used slash handler calls and direct ledger transitions. D498–D500 used the registered ApplicationCore handler via `cli/src/core/spine.ts:368–370` with a disposable workspace and no inference. The approved, unknown-only and open-decision controls behaved as expected. The observed success is at handler level. Verify full turn behavior during remediation. D501–D509 used synthetic ledger entries and direct state transitions. For D510 the real manager polled two stored exit fixtures, first a failure and then a passing rerun with a new check ID. The report said complete and the correction remained pending. D511–D513 exercised the detector and, for nonempty matches, the scope changes after simulated approval. No live operator decisions were changed.

XERJ returned individual pending entry cleanup at OpenCode `packages/util/src/teardown.ts:16`. Retain the idea of settling a specific entry while keeping durable decision history. Goose `documentation/docs/guides/recipes/recipe-reference.md:432` associates bounded retries with configured success checks. Adopt the explicit relationship and retain Nexus workspace and evidence rules. Neither peer result establishes the Nexus completion contract. Other queries remain per-slice work.

Keep a distinct test or source reference for every added finding. Expand this ledger as the review proceeds. No area is certified defect-free.

## Method for every slice

1. **Spec-driven development (SDD).** Reproduce on the selected base. Freeze the input, expected output, preserved state and failure behavior below in the slice description. Resolve any conflict with an existing public contract before changing it. The choices below are proposed defaults. Record deviations against the affected ID.
2. **XERJ reference coding.** Before writing tests or production changes, follow [the reference guide](../XERJ_REFERENCE_CODING.md#reference-coding-with-xerj). Run the slice's peer query below and look up the local symbol, for example `xerj def --prefix nexus-cli "planRetention"` or `xerj def --prefix nexus-core "patch_file"`. Use `nexus-test` for related tests. Verify every local hit with `git grep -n` or `git show` at the slice SHA. The index follows main. Record query, peer file and line, licence, decision and reason in the PR's Reference coding section. Record no relevant match honestly. If unavailable, record the error and inspect local and public peer source. Never index eval, payloads, secrets or user state. Do not rerank. Preview and submit a sanitized public field report after use.
3. **Test-driven development (TDD).** Add one failing regression per ID before its fix. Capture the command, base SHA, test diff, expected assertion, actual failure and exit code. A setup error cannot stand in for the intended failure. Implement the smallest passing change, rerun the identical test, refactor and rerun the slice suite. For an already-fixed ID, identify the fixing commit, show red on its predecessor and green on the target, and retain a regression.
4. **Review.** A different reviewer checks the contract, red and green evidence, negative controls and file boundary. Keep an evidence row per ID with base and fixed SHAs, test name, commands, outcomes, skipped cases, review links and remaining risks. Mark source, CI and installed verification separately. Keep failed attempts.

For the terminal pass, `xerj def --prefix nexus-core "Composer"` located `core/src/bin/nexus_tui/composer.rs:73`. The peer search `xerj search --prefix opencode "textarea paste cursor"` found references to history and part alignment at `packages/tui/src/mini/footer.prompt.tsx:89`. Those references motivated separate history and placeholder checks. They do not specify Nexus behavior.

Planning searches found an OpenCode display fixture at `packages/session-ui/src/components/apply-patch-file.test.ts:3` and Goose command documentation at `documentation/docs/guides/goose-cli-commands.md:677`. Use the former as an example of isolated patch inputs. Neither establishes mutation or cleanup semantics. The cache query returned reporting code at `packages/ai/script/recording-cost-report.ts:111`, insufficient to define admission policy. No peer code was copied. The following are implementation searches to run and refine, not claims of completed peer review.

| Slice | Peer query | Decision to document |
|---|---|---|
| DR01 | `xerj search --prefix goose "session delete limit"` | How omitted and malformed counts differ |
| DR02 | `xerj search --prefix opencode "test fixture cwd import.meta.url"` | How a child resolves its entry outside the package |
| DR03 | `xerj search --prefix goose "schedule remove"` | How creation establishes cleanup ownership |
| DR04 | `xerj search --prefix opencode "patch hunks context"` | Coordinates, repeated context, insertion and EOF semantics |
| DR05 | `xerj search --prefix goose "benchmark results aggregate"` | Which observations can enter a denominator. Use only generic terms. |
| DR06 | `xerj search --prefix opencode "cacheReadTokens cacheWriteTokens"` | Which provider fields overlap and when a price is unknown |
| DR07 | `xerj search --prefix goose "next_occurrence cron"` | Calendar advancement and sparse recurrence |
| DR08 | `xerj search --prefix goose "last_run job_id"` | How an observed job is distinguished from historical state |
| DR09 | `xerj search --prefix opencode "snapshot diff git commit"` | Delta ownership when a session returns to baseline |
| DR10 | `xerj search --prefix goose "git pathspec staged"` | Literal Git paths and repository-relative names |
| DR11 | `xerj search --prefix opencode "binary utf8 snapshot"` | Exact byte restoration or explicit refusal |
| DR12 | `xerj search --prefix opencode "GITHUB_OUTPUT exit code"` | Preserve exit status and per-invocation artifacts |
| DR13 | `xerj search --prefix opencode "diff maxEditLength"` | Bound work before allocating the edit trace |
| DR14 | `xerj search --prefix opencode "glob globstar"` | Recursive versus single-component matches |
| DR15 | `xerj search --prefix goose "case insensitive search"` | Candidate filtering consistent with final matching |
| DR16 | `xerj search --prefix opencode "documentSymbol children range"` | Declaration boundaries, nesting and documentation |
| DR17 | `xerj search --prefix opencode "diff truncated preview"` | Separate transport metadata from text |
| DR18 | `xerj search --prefix opencode "worktree create dispose"` | Acquisition failures and cleanup ownership |
| DR19 | `xerj search --prefix goose "benchmark patch tests"` | Refusing unexecuted or incomplete checks |
| DR20 | `xerj search --prefix opencode "snapshot diff untracked"` | Compare the full candidate to its frozen starting point |
| DR21 | `xerj search --prefix opencode "finishReason refusal"` | Preserve terminal state across the client boundary |
| DR22 | `xerj search --prefix goose "response.incomplete response.completed"` | Distinguish event types and response status |
| DR23 | `xerj search --prefix opencode "test runner failures reporter"` | Attribution across concurrent workers |
| DR24 | `xerj search --prefix goose "test discovery matrix"` | Discover maintained tests exactly once |
| DR25 | `xerj search --prefix opencode "maximum context length tokens"` | Separate requested counts from hard limits |
| DR26 | `xerj search --prefix opencode "git diff name-status"` | Preserve path identity and metadata-only changes |
| DR27 | `xerj search --prefix opencode "diff hunk lines"` | Keep hunk payload distinct from file headers |
| DR28 | `xerj search --prefix goose "upgrade lock rollback"` | Identify lock lifetime across launcher changes |
| DR29 | `xerj search --prefix opencode "uninstall purge config"` | Separate package ownership from opt-in state removal |
| DR30 | `xerj search --prefix opencode "install PATH fish shell"` | Compare path normalization and shell-specific quoting |
| DR31 | `xerj search --prefix goose "checksum manifest install"` | Distinguish artifact checks from package inventory |
| DR32 | `xerj search --prefix opencode "semver prerelease compare"` | Compare strict release parsing and numeric ordering |
| DR33 | `xerj search --prefix goose "cargo target directory release architecture"` | Bind the packaged paths to the actual Cargo output |
| DR34 | `xerj search --prefix opencode "build dist manifest files"` | Compare clean staging and deterministic file enumeration |
| DR35 | `xerj search --prefix goose "homebrew formula sha256 license"` | Bind each formula entry to the selected asset and its metadata |
| DR36 | `xerj search --prefix opencode "sessionID message stream event"` | Route events to the originating request |
| DR37 | `xerj search --prefix goose "protocol deserialize response error"` | Separate transport diagnostics from typed client failures |
| DR38 | `xerj search --prefix opencode "AsyncIterator return abort signal"` | Inspect cancellation while a consumer awaits the next event |
| DR39 | `xerj search --prefix goose "session configuration clone"` | Capture the options actually used at startup |
| DR40 | `xerj search --prefix goose "paused task cancel"` | Check legal state transitions without resuming work |
| DR41 | `xerj search --prefix opencode "validate config model discovery"` | Align validated options with runtime behavior |
| DR42 | `xerj search --prefix goose "resume request acknowledgement persistence"` | Compare durable request outcomes and replay handling |
| DR43 | `xerj search --prefix opencode "task status result summary"` | Separate per-unit evidence from job completion |
| DR44 | `xerj search --prefix opencode "TextDecoder stream byteLength"` | Keep byte budgets separate from decoding boundaries |
| DR45 | `xerj search --prefix goose "schedule running jobs resume"` | Identify durable schedule ownership across resume and recreation |
| DR46 | `xerj search --prefix opencode "session updated status persistence"` | Compare idempotent status delivery and repair after interruption |
| DR47 | `xerj search --prefix goose "cron next run missed"` | Separate bounded history from selection of the latest slot |
| DR48 | `xerj search --prefix goose "mcp http transport"` | Compare response matching, endpoint selection and uncertain delivery. |
| DR49 | `xerj search --prefix opencode "mcp subprocess stderr"` | Trace stream ownership and shutdown on initialization failure. |
| DR50 | `xerj search --prefix goose "next_cursor list_tools"` | Compare pagination and incomplete discovery handling. |
| DR51 | `xerj search --prefix opencode "mcp tool name"` | Inspect server qualification and duplicate naming. |
| DR52 | `xerj search --prefix goose "session_prompt request_id"` | Separate turn identity from request correlation. |
| DR53 | `xerj search --prefix opencode "acp session close"` | Trace cancellation and disposal during startup. |
| DR54 | `xerj search --prefix opencode "workDoneProgress token"` | Compare progress tracking and readiness gates. |
| DR55 | `xerj search --prefix opencode "lsp diagnostic severity"` | Compare location normalization and ranking before output limits. |
| DR56 | `xerj search --prefix goose "symlink_metadata remove_file"` | Compare the identity of an entry with that of its target. |
| DR57 | `xerj search --prefix opencode "replaceAll oldString"` | Compare uniqueness rules, empty targets and newline handling. |
| DR58 | `xerj search --prefix opencode "tree-sitter regex"` | Check how JS and TS literals are distinguished from syntax. |
| DR59 | `xerj search --prefix goose "unified diff hunk"` | Compare metadata parsing and preservation of unchanged lines. |
| DR60 | `xerj search --prefix goose "git status porcelain"` | Trace conflicted paths, type changes and branch state. |
| DR61 | `xerj search --prefix goose "to_rfc3339"` | Inspect timestamp conversion, precision and error handling. |
| DR62 | `xerj search --prefix opencode "exitCode timedOut"` | Compare result envelopes, timeout reporting and presentation. |
| DR63 | `xerj search --prefix goose "pty exit_status stdout"` | Inspect PTY status and output decoding across buffer boundaries. |
| DR64 | `xerj search --prefix goose "child try_wait background"` | Trace ownership of a child after the caller receives a response. |
| DR65 | `xerj search --prefix opencode "background process name"` | Compare duplicate registration, cancellation and startup validation. |
| DR66 | `xerj search --prefix goose "test filter execution"` | Compare suite selection and evidence of actual test execution. |
| DR67 | `xerj search --prefix opencode "test results skipped"` | Check run-level aggregation and skipped counts. |
| DR68 | `xerj search --prefix goose "pytest npm test"` | Check how project metadata determines the runner and accepted options. |
| DR69 | `xerj search --prefix opencode "timeout child process exit"` | Compare timer ownership and descendant cleanup on normal return. |
| DR70 | `xerj search --prefix goose "exit_status timed_out"` | Compare task outcome, cancellation and infrastructure failure precedence. |
| DR71 | `xerj search --prefix opencode "tool timeout status"` | Trace the same terminal state across evidence consumers. |
| DR72 | `xerj search --prefix goose "validation checks result"` | Compare individual command success with acceptance of all required checks. |
| DR73 | `xerj search --prefix opencode "prompt submit pending input"` | Compare queued submission, editing and quit handling. |
| DR74 | `xerj search --prefix goose "session startup ready"` | Inspect explicit connection state and option parsing boundaries. |
| DR75 | `xerj search --prefix goose "grapheme cursor width"` | Compare editing boundaries with visual row coordinates. |
| DR76 | `xerj search --prefix opencode "realignEditorPromptParts paste"` | Compare structured paste spans and literal text. |
| DR77 | `xerj search --prefix opencode "restore prompt draft"` | Compare acknowledgement correlation and restoration of local content. |
| DR78 | `xerj search --prefix opencode "keypress focus paste"` | Compare burst routing and active input ownership. |
| DR79 | `xerj search --prefix opencode "sidebar focus resize"` | Inspect hidden panel focus and global key precedence. |
| DR80 | `xerj search --prefix opencode "file diff sidebar"` | Compare navigable session changes with individual edit records. |
| DR81 | `xerj search --prefix goose "session reset usage"` | Trace reset of turn metadata on reconnect. |
| DR82 | `xerj search --prefix opencode "tool status completed error"` | Compare how assistant text and terminal tool states share one timeline. |
| DR83 | `xerj search --prefix nexus-cli "CARGO_TARGET_DIR NEXUS_TUI_BIN"` | Compare source build discovery with explicit and packaged executable selection. |
| DR84 | `xerj search --prefix goose "scroll offset viewport"` | Compare clamping after wrapping with selection of the active plan item. |
| DR85 | `xerj search --prefix opencode "worktree branch destination"` | Compare branch selection with persistence of the checkout and base commit. |
| DR86 | `xerj search --prefix goose "worktree merge conflict abort"` | Check how existing operations and local output are protected. |
| DR87 | `xerj search --prefix opencode "git write-tree index"` | Look for snapshot methods that leave the original index intact. |
| DR88 | `xerj search --prefix opencode "Worktree.remove"` | Trace deletion failure and reporting through the implementation beyond the API declaration. |
| DR89 | `xerj search --prefix goose "worktree list porcelain"` | Compare inventory parsing, lock reporting and detached checkouts. |
| DR90 | `xerj search --prefix opencode "git diff binary apply"` | Check byte transport and index reconstruction. |
| DR91 | `xerj search --prefix opencode "Session.fork"` | Compare explicit fork boundaries with the retained exchange and archive records. |
| DR92 | `xerj search --prefix opencode "git cherry patch-id"` | Check which integration signals are used for destructive cleanup. |
| DR93 | `xerj search --prefix goose "worktree remove"` | Look for operation checks and preservation of local output before deletion. |
| DR94 | `xerj search --prefix opencode "git rebase autostash"` | Compare the treatment of skipped commits, working bytes and staged content. |
| DR95 | `xerj search --prefix goose "merge-base symbolic-ref"` | Look for checks on both source and destination before mutation. |
| DR96 | `xerj search --prefix opencode "git worktree switch branch"` | Compare stale registration handling and branch configuration lifetime. |
| DR97 | `xerj search --prefix goose "ls-files OsString"` | Check byte-preserving filename handling between Git and filesystem APIs. |
| DR98 | `xerj search --prefix opencode "session workspace worktree fork"` | Compare the persisted workspace and the checkout actually selected after a fork. |
| DR99 | `xerj search --prefix goose "session metadata update"` | Identify fields kept across incremental session writes. |
| DR100 | `xerj search --prefix opencode "resume pending tool"` | Compare treatment of a pending tool whose result is absent. |
| DR101 | `xerj search --prefix goose "session resume validation"` | Look for separation of past results and currently usable evidence. |
| DR102 | `xerj search --prefix opencode "Session.list sessionID"` | Compare scoped lookup, stable keys and ID aliases. |
| DR103 | `xerj search --prefix goose "session index rebuild"` | Check recovery after stale metadata and interrupted writes. |
| DR104 | `xerj search --prefix opencode "SessionID schema"` | Compare typed record identifiers with file classifications. |
| DR105 | `xerj search --prefix goose "session not found read error"` | Trace how callers distinguish missing sessions from unavailable data. |
| DR106 | `xerj search --prefix opencode "session resume cleanup"` | Compare ordering between selection, startup work and foreground process launch. |
| DR107 | `xerj search --prefix goose "session retention cleanup"` | Look for explicit opt-in and a bounded preview. |
| DR108 | `xerj search --prefix opencode "state directory cleanup"` | Compare active storage roots with the scope of cleanup. |
| DR109 | `xerj search --prefix goose "dry run delete"` | Trace preview flags and partial failure reporting. |
| DR110 | `xerj search --prefix opencode "session pinned metadata"` | Check how unknown protection state affects collection eligibility. |
| DR111 | `xerj search --prefix goose "session delete files"` | Compare ownership and reconciliation of companion files. |
| DR112 | `xerj search --prefix opencode "session diff workspaceID"` | Compare stable workspace and session keys for edit history. |
| DR113 | `xerj search --prefix goose "log retention modified"` | Look for active writer detection during rotation or removal. |
| DR114 | `xerj search --prefix opencode "session status completed"` | Compare terminal status reconstruction and malformed log handling. |
| DR115 | `xerj search --prefix goose "replay tool result error"` | Trace failure messages and CLI exit status. |
| DR116 | `xerj search --prefix opencode "snapshot restore gitignore"` | Compare cleanup selection before and after tree changes. |
| DR117 | `xerj search --prefix opencode "write-tree"` | Examine tree parity controls and separate staging from checkout. |
| DR118 | `xerj search --prefix opencode "snapshot diffFiles"` | Compare path scope and tracking of new files. |
| DR119 | `xerj search --prefix goose "snapshot persist rollback"` | Check how partial writes are reconciled. |
| DR120 | `xerj search --prefix opencode "update-ref prune"` | Check expected ref identity and retry behavior. |
| DR121 | `xerj search --prefix goose "resume workflow"` | Compare persisted reservation and restart phases. Check which effects can repeat. |
| DR122 | `xerj search --prefix opencode "session replay snapshot"` | Compare self-contained history with live draft dependencies. |
| DR123 | `xerj search --prefix opencode "schema validation limit"` | Compare limits before and after translation into executable checks. |
| DR124 | `xerj search --prefix goose "subcommand parse"` | Distinguish action routing from free-text requests before dispatch. |
| DR125 | `xerj search --prefix opencode "output truncated filepath"` | Evaluate bounded display and complete retrieval of long records. |
| DR126 | `xerj search --prefix goose "retry failed task"` | Compare pending decisions and retryable failures in progress reports. |
| DR127 | `xerj search --prefix opencode "command readonly"` | Compare command classification across interactive clients. |
| DR128 | `xerj search --prefix opencode "pending request resolve"` | Compare consuming one pending request with replaying an old answer. |
| DR129 | `xerj search --prefix goose "reviewer model selection"` | Look for separation between producing and reviewing work. Keep the Nexus independence rule explicit. |
| DR130 | `xerj search --prefix opencode "retryAfterMs"` | Separate a provider delay from the deadline for an operator decision. |
| DR131 | `xerj search --prefix opencode "rateLimitReset retryAfterMs"` | Compare expiry of simultaneous conditions and their evidence sources. |
| DR132 | `xerj search --prefix goose "model context_limit"` | Distinguish configured limits from refreshed model metadata. |
| DR133 | `xerj search --prefix opencode "provider priority sorting"` | Compare deterministic ranking after a preferred slot fills. |
| DR134 | `xerj search --prefix goose "validate recipe dependencies"` | Compare graph validation at import and execution. |
| DR135 | `xerj search --prefix opencode "provider schema model id"` | Compare provider identifiers, reference resolution and validation diagnostics. |
| DR136 | `xerj search --prefix goose "resume session interrupted"` | Compare active ownership with historical process identity. |
| DR137 | `xerj search --prefix opencode "session status retry"` | Separate a scheduled wait from an unclean exit and a pending choice. |
| DR138 | `xerj search --prefix goose "interrupted tool response"` | Compare finalizing completed results with restarting unfinished work. |
| DR139 | `xerj search --prefix opencode "session replay result"` | Compare restored completion metadata with the original record. |
| DR140 | `xerj search --prefix goose "resume session cancelled"` | Check how explicit and implicit selection handle terminal states. |
| DR141 | `xerj search --prefix goose "task completion verification"` | Separate a finished execution from an accepted deliverable. |
| DR142 | `xerj search --prefix opencode "todo completed status"` | Compare user decisions with subsequent progress updates. |
| DR143 | `xerj search --prefix opencode "throwIfAborted"` | Compare cancellation checks immediately before an attempt and after waiting. |
| DR144 | `xerj search --prefix goose "stderr response result"` | Compare diagnostic draining and response validation. |
| DR145 | `xerj search --prefix opencode "FileTime assert read"` | Examine what binds a write to the version actually seen by the caller. |
| DR146 | `xerj search --prefix goose "file changed since last read"` | Check missing, replaced and oversized file handling. |
| DR147 | `xerj search --prefix opencode "edit oldString newString"` | Compare ambiguous replacements and the evidence required for a safe retry. |
| DR148 | `xerj search --prefix goose "retry tool result"` | Compare lost replies and explicit failure states before resubmission. |
| DR149 | `xerj search --prefix opencode "read offset limit line numbers"` | Compare page coordinates, continuation and range validation. |
| DR150 | `xerj search --prefix goose "read take limit bytes"` | Check where the stream itself enforces the read limit. |
| DR151 | `xerj search --prefix opencode "mtime file stat cache"` | Compare identity changes with recursive and multi-file dependencies. |
| DR152 | `xerj search --prefix opencode "shell cwd arguments"` | Compare shell parsing and working directory selection. |
| DR153 | `xerj search --prefix goose "tool call failure retry"` | Compare pending operations with completed observations and partial failures. |
| DR154 | `xerj search --prefix opencode "maxBytes maxLines truncated"` | Compare independent budgets and explicit omission metadata. |
| DR155 | `xerj search --prefix goose "install directory already exists"` | Compare ownership checks before replacing a directory. |
| DR156 | `xerj search --prefix opencode "install rename rollback"` | Compare same-filesystem staging, activation and recovery. |
| DR157 | `xerj search --prefix goose "Cargo.toml package version"` | Compare manifest parsing with exact version-field updates. |
| DR158 | `xerj search --prefix opencode "semver.valid semver.prerelease semver.compare"` | Separate syntax, release policy and channel normalization. |
| DR159 | `xerj search --prefix opencode "package version target arch"` | Compare build identity and platform verification before staging. |
| DR160 | `xerj search --prefix goose "binary version smoke"` | Compare exact observed versions with the target. |
| DR161 | `xerj search --prefix opencode "platform arch release asset"` | Compare platform aliases and asset keys across clients. |
| DR162 | `xerj search --prefix goose "archive checksum manifest"` | Compare the scope of allowed metadata changes. |
| DR163 | `xerj search --prefix opencode "stable release prerelease"` | Compare stable precedence and status labels. |
| DR164 | `xerj search --prefix goose "changelog release version"` | Compare version references in examples and dated headings. |
| DR165 | `xerj search --prefix goose "temporary directory cleanup"` | Compare ownership of generated files and per-run cleanup. |
| DR166 | `xerj search --prefix opencode "dependency graph dependencies"` | Compare graph completeness and deterministic identity. |
| DR167 | `xerj search --prefix opencode "sessionID resume session"` | Compare the requested and restored identity. |
| DR168 | `xerj search --prefix goose "response result deserialize"` | Compare validation of method-specific response payloads. |
| DR169 | `xerj search --prefix opencode "signal removeEventListener abort"` | Check listener ownership across task boundaries. |
| DR170 | `xerj search --prefix opencode "SIGTERM SIGKILL abort"` | Distinguish a requested interrupt from cleanup completion. |
| DR171 | `xerj search --prefix goose "child wait stderr exit"` | Compare error reporting with evidence that a process stopped. |
| DR172 | `xerj search --prefix opencode "stdout close exit child"` | Compare stream exhaustion with child termination. |
| DR173 | `xerj search --prefix opencode "queue interrupt pending message"` | Check acknowledgment and cancellation for queued requests. |
| DR174 | `xerj search --prefix goose "session token usage total"` | Compare per-request attribution across concurrent work. |
| DR175 | `xerj search --prefix opencode "session load history replay"` | Compare replay completeness with preview limits and call pairing. |
| DR176 | `xerj search --prefix goose "message role tool response"` | Compare durable message origin and tool status with rendered text. |
| DR177 | `xerj search --prefix opencode "requestId inFlight"` | Check how concurrent calls identify the owner of a reservation. |
| DR178 | `xerj search --prefix goose "retry request usage"` | Compare retry accounting and provider evidence across attempts. |
| DR179 | `xerj search --prefix opencode "usage inputTokens outputTokens"` | Compare numeric validation and missing observations. |
| DR180 | `xerj search --prefix opencode "cacheRead cacheWrite inputTokens"` | Separate cumulative updates, independent components and missing quantities. |
| DR181 | `xerj search --prefix opencode "model cost input output"` | Check model uniqueness and the minimum evidence for a price. |
| DR182 | `xerj search --prefix opencode "response.body.cancel"` | Compare resource release on refusal with normal consumption. |
| DR183 | `xerj search --prefix opencode "providerID baseURL connected"` | Compare selection identity and operator overrides. |
| DR184 | `xerj search --prefix opencode "providerID modelID recent"` | Compare recent entries with available models and provider readiness. |
| DR185 | `xerj search --prefix goose "list_models cache"` | Check how malformed catalogs differ from valid empty lists. |
| DR186 | `xerj search --prefix opencode "defaultModel providerID modelID"` | Compare explicit model precedence with automatic choice. |
| DR187 | `xerj search --prefix opencode "provider connect cancel"` | Compare pending setup ownership and rollback. |
| DR188 | `xerj search --prefix opencode "dialog model onClose"` | Trace selection and dismissal when a dialog replaces another. |
| DR189 | `xerj search --prefix opencode "AbortSignal.timeout AbortSignal.any"` | Check whether timeout and cancellation reach the underlying fetch. |
| DR190 | `xerj search --prefix opencode "server.close afterEach"` | Compare deterministic fixture teardown after failed setup. |
| DR191 | `xerj search --prefix goose "session directory migration"` | Compare active state paths and reporting of partial enumeration. |
| DR192 | `xerj search --prefix opencode "session message schemaVersion"` | Compare durable record checks with the read-only diagnosis path. |
| DR193 | `xerj search --prefix opencode "config file parse schema"` | Separate invalid file type, unusable format and absent optional state. |
| DR194 | `xerj search --prefix opencode "config sources precedence"` | Look for provenance captured during effective configuration resolution. |
| DR195 | `xerj search --prefix opencode "signal.aborted throwIfAborted"` | Compare cancellation checks before starting work and during dispatch. |
| DR196 | `xerj search --prefix opencode "signal.aborted prompt cancel"` | Compare prompt cancellation, EOF and declined confirmation. |
| DR197 | `xerj search --prefix goose "diagnostics inference request"` | Separate paid probes from repeatable local verification. |
| DR198 | `xerj search --prefix opencode "diagnostics status path"` | Check per-object verification and explicit incomplete outcomes. |
| DR199 | `xerj search --prefix opencode "queue concurrency active"` | Compare admission of fresh and recovered work against one capacity limit. |
| DR200 | `xerj search --prefix goose "scheduler lock cleanup"` | Inspect release of partial startup resources. |
| DR201 | `xerj search --prefix opencode "AbortController signal reason"` | Compare preservation of the original cancellation reason on repeat requests. |
| DR202 | `xerj search --prefix goose "scheduler cleanup retention"` | Compare long-running maintenance with startup cleanup. |
| DR203 | `xerj search --prefix goose "scheduler job result"` | Compare expected work and attempt identity with returned results. |
| DR204 | `xerj search --prefix opencode "job status result"` | Look for consistent completion snapshots and status projections. |
| DR205 | `xerj search --prefix goose "scheduler running_jobs"` | Compare serialized size limits and persisted record checks. |
| DR206 | `xerj search --prefix goose "scheduler retry request"` | Separate durable acceptance from transient mailbox cleanup. |
| DR207 | `xerj search --prefix opencode "FileWatcher"` | Compare watcher ownership and replacement cleanup. |
| DR208 | `xerj search --prefix goose "retry backoff"` | Compare bounded retries and cancellation on shutdown. |
| DR209 | `xerj search --prefix opencode "glob match"` | Check wildcard units and separator handling against local fixtures. |
| DR210 | `xerj search --prefix opencode "debounce"` | Compare cleanup and elapsed time with the fixed first-event window. |
| DR211 | `xerj search --prefix goose "scheduler job status"` | Check how resumed attempts and durable completion identities are distinguished. |
| DR212 | `xerj search --prefix opencode "retry"` | Look for independent retry counters and specify local streak rules where peer evidence is absent. |
| DR213 | `xerj search --prefix goose "atomic write"` | Compare read failure handling and preflight size checks before replacement. |
| DR214 | `xerj search --prefix opencode "snapshot restore"` | Look for compatible state migrations under changing limits. |
| DR215 | `xerj search --prefix goose "job_status"` | Check retention rules for active versus historical records. |
| DR216 | `xerj search --prefix goose "pending_requests"` | Distinguish request discovery from durable acknowledgement. |
| DR217 | `xerj search --prefix opencode "exitCode"` | Compare named and aggregate CLI refusal semantics. |
| DR218 | `xerj search --prefix goose "scheduler status"` | Compare current runner presence with saved observations. |
| DR219 | `xerj search --prefix goose "dry_run"` | Identify reusable read-only decision paths and unavailable inputs. |
| DR220 | `xerj search --prefix opencode "changedPaths"` | Check how canonical changed paths reach a preview. |
| DR221 | `xerj search --prefix opencode "worktree remove"` | Compare targeted removal, rediscovery and registration checks. |
| DR222 | `xerj search --prefix goose "worktree branch"` | Identify durable evidence for adopting an existing checkout. |
| DR223 | `xerj search --prefix opencode "porcelain"` | Check how explicit file visibility is requested during cleanup. |
| DR224 | `xerj search --prefix opencode "branch name"` | Compare ref validation and stable names across restart. |
| DR225 | `xerj search --prefix opencode "treeDiff"` | Compare source and destination selection for complete changes. |
| DR226 | `xerj search --prefix opencode "diff --name-only"` | Compare explicit rename handling and reproducible path lists. |
| DR227 | `xerj search --prefix opencode "nuls"` | Trace raw path parsing and compare first-parent receipt recovery. |
| DR228 | `xerj search --prefix goose "merge conflict"` | Distinguish an unmerged index from a failed Git command. |
| DR229 | `xerj search --prefix opencode "exitCode"` | Separate process outcome from evidence of test execution. |
| DR230 | `xerj search --prefix opencode "test summary"` | Look for independent report parsing and aggregation rules. |
| DR231 | `xerj search --prefix goose "scheduler dependencies"` | Compare prerequisites and per-unit check selection. |
| DR232 | `xerj search --prefix opencode "task completion"` | Identify the barrier for final verification of a complete graph. |
| DR233 | `xerj search --prefix opencode "worktree status"` | Compare index and working-tree validation with commit identity. |
| DR234 | `xerj search --prefix opencode "worktree remove"` | Trace cleanup responsibility after partial creation. |
| DR235 | `xerj search --prefix goose "event sequence"` | Compare durable event ordering with wall-clock timestamps. |
| DR236 | `xerj search --prefix opencode "session summary"` | Look for one projection shared by text and structured inspection. |
| DR237 | `xerj search --prefix goose "append history"` | Compare record framing and restart after an incomplete line. |
| DR238 | `xerj search --prefix opencode "session export"` | Compare history selection against the persisted session. |
| DR239 | `xerj search --prefix goose "recording gap"` | Check how incomplete recordings are represented during replay. |
| DR240 | `xerj search --prefix opencode "manifest"` | Compare supported schema checks and normalization order. |
| DR241 | `xerj search --prefix goose "sync_all rename"` | Distinguish publication from durability errors. |
| DR242 | `xerj search --prefix goose "write_all"` | Inspect byte completion and exclusive file cleanup. |
| DR243 | `xerj search --prefix opencode "appendFile"` | Compare failure reporting for optional and required writes. |
| DR244 | `xerj search --prefix opencode "TextDecoder stream"` | Compare incremental decoding and partial final pages. |
| DR245 | `xerj search --prefix goose "command deduplication"` | Distinguish command identity from display text. |
| DR246 | `xerj search --prefix opencode "exitCode signal"` | Preserve signal and status as separate fields. |
| DR247 | `xerj search --prefix goose "session recovery"` | Compare outstanding work and transition summaries. |
| DR248 | `xerj search --prefix opencode "pending tasks"` | Check how unresolved tasks survive trimming. |
| DR249 | `xerj search --prefix goose "optional checks"` | Compare blocking failures with reported risks. |
| DR250 | `xerj search --prefix opencode "snapshot hash"` | Compare unavailable inputs with actual content hashes. |
| DR251 | `xerj search --prefix goose "changed files"` | Check how scope is applied during revalidation. |
| DR252 | `xerj search --prefix opencode "requestID pending"` | Compare distinct pending decisions with resolved subjects. |
| DR253 | `xerj search --prefix goose "completion checks"` | Inspect the decision point for unresolved work. |
| DR254 | `xerj search --prefix opencode "safeParse update"` | Compare per-entry validation before mutation. |
| DR255 | `xerj search --prefix goose "approval status"` | Separate operator disposition from test evidence. |
| DR256 | `xerj search --prefix goose "retry attempts"` | Compare retry budgets with retained history. |
| DR257 | `xerj search --prefix opencode "retry sessionID"` | Compare retry linkage across task scopes. |
| DR258 | `xerj search --prefix goose "clarification request"` | Compare confirmation subjects with queued instructions. |
| DR259 | `xerj search --prefix opencode "quoted string"` | Examine paired delimiters and apostrophes. |

## Batch 1. Protect stored state

### DR01 · Validate before deletion

**Write boundary** — `cli/src/{checkpoint,repl,index,slash/workspace_commands,core/retention}.ts`, `cli/test/{checkpoint_prune,retention}.test.ts` (new prune test). Hold `FILE_cli_src_repl.ts` and `FILE_cli_src_index.ts`. Run the checkpoint and retention suites, including confinement, hook failures and v2 state.

- **D01 · High.** At `cli/src/repl.ts:2081`, `cli/src/slash/workspace_commands.ts:319` and `cli/src/checkpoint.ts:1179–1185`, distinguish omission from bad input. Seed three snapshots and a Git-backed set. Reproduce `/checkpoint prune oops` deleting all three in the REPL and the other router silently defaulting. Both must report invalid arguments for junk, fractions, negatives, surplus arguments and unsafe integers. Direct manager calls must reject NaN and infinity. Compare IDs, refs and file hashes before and after rejection. Omission keeps 20, an explicit 2 keeps the newest two, and explicit 0 retains its deliberate prune-all behavior.
- **D02 · High.** At `cli/src/index.ts:1010–1011` and `cli/src/core/retention.ts:725–729,784–830`, reject negative, fractional, malformed and overflowing day or MiB inputs before planning or mutation. Exercise `--max-age-days=-1`, `--max-size-mb=0.5`, `12junk` and overflow after unit conversion. Require a nonzero exit and no deletion in both real and dry-run modes using disposable state. Reject invalid numeric API values too. Verify defaults, explicit zero, valid age and size limits, pinned/current exclusions and agreement between preview and execution on identical fixtures. Existing zero controls include `cli/test/retention_state_v2.test.ts:128` and `cli/test/retention_checkpoint_confinement.test.ts:33`.

### DR02 · Make the example harness reliable

**Write boundary** — `cli/test/helpers/audit_fixture.ts`, `cli/test/{schedule_examples,trigger_examples}.test.ts`. Land before DR03 and DR08. Run both example tests on Node 22 and 24.

- **D13 · Low.** At `cli/test/helpers/audit_fixture.ts:399–403`, `cli/test/schedule_examples.test.ts:25–27` and `cli/test/trigger_examples.test.ts:28–37`, reproduce missing `tsx` from an unrelated fixture repository. In isolated copies exercise missing, stale and current dist. Resolve both the loader and source entry relative to the CLI package when needed. Keep the child's working directory in the fixture. Verify the actual schedule receipt and trigger job, correct entry selection and a fixture path containing spaces. Building first must not mask the fallback test.

### DR03 · Limit schedule cleanup to this invocation

**Write boundary** — `examples/schedules/run.sh`, `cli/test/schedule_examples.test.ts`. Run the schedule example and schedule CLI suites.

- **D03 · High.** The EXIT trap at `examples/schedules/run.sh:13–20` precedes creation at line 40. The CLI rejects duplicates at `cli/src/schedule_cli.ts:146` and removes receipts at lines 205–215. Seed an existing name and receipts, run the script, require a nonzero exit and byte-identical originals. Cover early trust failure, custom names, failure after successful creation and success. Record ownership only on successful creation. Clean up only the created schedule and runner started here. Preserve a pre-existing runner and the original failure status.

## Batch 2. Apply patches correctly

### DR04 · One atomic patch contract

**Write boundary** — `core/src/file_ops.rs` including its tests. The advertised unified diff contract is in `cli/src/core/capability_definitions/fs.ts:339–350`. Keep parsing, matching and serialization together so a partially fixed path cannot claim success. Run the Rust file tests and repeat the fixtures through a fresh `harness-core --files-only` build.

Parse headers and counts, resolve all hunks in order against original lines, then publish once through the existing checked writer. Preserve the expected hash, confinement, size checks and CRLF handling. Reject invalid counts, overlaps, out-of-range coordinates and ambiguous headerless matches without changing bytes. Preserve unique headerless snippets. For standard patches compare bytes with an independent expected fixture and, where supported, `git apply --unidiff-zero` in a separate disposable copy.

| ID | Regression at core/src/file_ops.rs | Required result |
|---|---|---|
| **D04 · High** | Lines 1969–1980 and 2026–2041 ignore the header. Replace line 3 of `a\nb\na\n` with c. Then test two hunks that change a to b and the original b to c. | First result is `a\nb\nc\n`. Second is `b\nc\n`. Never rematch an earlier replacement. A failed second hunk leaves the original unchanged. |
| **D05 · High** | Lines 2022–2024 skip empty old ranges. Exercise insertion into an empty file, before the first line, between lines and at EOF. Mix a replacement with an insertion. | Exact bytes match. Every successful result has `applied_hunks == total_hunks > 0`. An invalid insert aborts all changes. |
| **D07 · Medium** | Lines 2050–2058 restore a terminator after deleting the last line. Delete the sole line and all lines in LF and CRLF fixtures. | File length is zero. Deleting one of two blank lines retains exactly one blank line. |
| **D08 · Medium** | Lines 1997–1999 treat `\ No newline at end of file` as text. Exercise old-only, new-only and both-side markers, including CRLF. | The old marker constrains matching and the new marker controls output. Never write a marker as content. Reject misplaced markers before mutation. |

## Batch 3. Restore qualification integrity

### DR05 · Separate T4 observations from eligible evidence

**Write boundary** — `eval/score.mjs`, `cli/test/eval_integrity.test.ts`. Run the integrity suite and T4 smoke in `cli/test/eval_harness.test.ts:100–125` with local scripted fixtures. Use no held-out material.

- **D06 · High.** `eval/run.mjs:316` records contamination. `eval/score.mjs:157–189` admits it to T4 despite pooled exclusions at lines 105–108. Extend the nine-class fixture at `cli/test/eval_integrity.test.ts:241–260`. Keep the original observations and contamination count visible. Exclude contaminated records from all qualification counts, validity and truthfulness numerators and denominators. Retain existing evidence checks and rerun history.
- **Proposed gate.** Require five clean eligible runs for every class and zero contaminated active T4 rows, consistent with T3 at `eval/score.mjs:207–218`. This explicitly fails even with surplus clean runs until the contaminated row is superseded by a valid rerun. Compare JSON and text. Assert 45 clean passes, 45 contaminated fails with zero eligible, one contaminated fails with four eligible in its class, and a legitimate clean replacement restores eligibility without erasing history. Missing evidence, wrong source, false verification, crash and timeout must still fail. Check unrelated T3 and pooled results for regressions.
- Re-score available authorized prior result files read-only. Flag any affected verdict with the original and corrected counts. If inputs are unavailable, record historical impact as unknown. Synthetic passing controls do not qualify a release.

## Batch 4. Enforce usage budgets

### DR06 · Reconcile provider reports and admission

**Write boundary** — `cli/src/usage.ts`, `cli/test/{provider_limits,prompt_cache}.test.ts`, `docs/CLOUD_PROVIDERS.md`. Run these tests plus cloud provider and JSON contract suites using synthetic receipts and local mocks. Keep pricing rules and the distinction between provider-reported and estimated cost documented at `docs/CLOUD_PROVIDERS.md:226–239`.

- **D09 · Medium.** At `cli/src/usage.ts:121–129,193,213`, compute charged input once per protocol. Anthropic and Bedrock report cache reads and writes separately. Include both even when only writes are present. Other protocols already including cached input must count it once. With 100 base, 300 read, 100 written and 10 output, assert 510 consumed and rejection of five more against 500 in each scope. An inclusive 500-input report with the same output must also total 510. Check exact-limit equality, reserved requests, release, opt-out accounting and cache percentages against `cli/test/prompt_cache.test.ts:55–67`.
- **D10 · Medium.** At `cli/src/usage.ts:196–199,216–220`, a global USD cap must refuse the next cloud request if an earlier chargeable request has unknown cost. Explain why and identify the limit without exposing request data. Test missing cost with otherwise valid usage, interrupted requests, a reported zero, known cost below and at cap, uncapped operation and receipt suppression. Preserve provider-only estimates where already supported. No global price substitution. Local calls and pre-send refusals must not consume budget. Verify refusal creates no reservation.

## Batch 5. Correct scheduling and trigger reporting

### DR07 · Search a complete calendar

**Write boundary** — `cli/src/core/schedule.ts`, `cli/test/schedule.test.ts`. Run schedule, engine and missed-slot tests.

- **D11 · Medium.** Replace the four-year assumptions at `cli/src/core/schedule.ts:19–20,112–132,141–153,183–188`. Use a bounded Gregorian cycle or equivalent calendar reasoning for validation, minimum gap and runtime lookup. Skip disallowed fields efficiently. Compare against an independent UTC day-based oracle. For `0 0 */30 2 5`, validation must succeed and the next slot after 2024-01-01 UTC must be 2030-02-01 00:00 UTC. Verify the leap-day gap from 2096 to 2104, impossible February 31, UTC boundaries, weekday rules, strictly increasing slots and the five-minute floor. Bound work for impossible dates and dense scans. Avoid scanning every minute of 400 years.

### DR08 · Wait for a fresh trigger job

**Write boundary** — `examples/triggers/run.sh`, `cli/test/trigger_examples.test.ts`. Requires DR02. Run the example and trigger firer tests on Node 22 and 24.

- **D12 · Medium.** `examples/triggers/run.sh:57–74` accepts any positive lifetime count. Capture the armed trigger's count and last job/event before delivery using the status fields at `cli/src/triggers_cli.ts:373–375` and `cli/src/core/trigger_firer.ts:412–415`. Observe advancement and a new job identity in the same response. Follow only that job. Test file and webhook modes with a prior firing, delayed new job, unchanged status through timeout, reset, malformed status and refusal. The unchanged case must exit nonzero without printing or following the old job. Correlate the event where available. If concurrent firings make attribution ambiguous, report uncertainty.

## Batch 6. Preserve user work in Git and recovery

**Priority override for the extended audit.** Keep stable batch numbers for traceability. Run DR09–DR11 alongside the first data-loss fixes, serializing DR09 after DR01 for shared files. Run DR12 before relying on Action evidence. Run DR13 after DR11. These follow-up observations used a disposable source archive at the plan SHA, Node 24.11.1 and Git 2.43.0. All commits below were in newly initialized fixture repositories.

### DR09 · Enforce session scope at both commit entry points

**Write boundary** — `cli/src/{repl,slash/workspace_commands,core/session_diff,git}.ts`, `cli/test/{session_diff_review,collaboration_concurrency}.test.ts`. Hold `FILE_cli_src_repl.ts`. Drive the real slash handler and the REPL. Assert HEAD tree, index and worktree independently.

- **D14 · High.** `cli/src/core/session_diff.ts:425,838–851` retains edit history but drops net-zero files from the review. At `cli/src/slash/workspace_commands.ts:293–302` and `cli/src/repl.ts:1480–1485` an empty list falls through to a full commit. With an unrelated untracked notes file, edit app then restore its original contents through the tracker. The slash handler returned success and committed only notes. Require an explicit no-op or refusal with identical HEAD, index and notes. Also cover review errors, a real session delta and deliberate `--all`.
- **D15 · High.** At `cli/src/core/session_diff.ts:498–521,840–848` and `cli/src/git.ts:348–359`, session ownership of a delta becomes ownership of the entire file. Seed HEAD with a base line, append a user line before first touch, then append a Nexus line. Review marked only the Nexus line added. The scoped commit added both. Compare the first-touch baseline with HEAD and index before staging. Refuse mixed content with a clear explanation unless explicitly including all work. Test staged and unstaged changes, pre-existing untracked files, clean baselines and intervening changes. A refusal must preserve both contributions.

### DR10 · Keep the index scoped to literal filenames

**Write boundary** — `cli/src/git.ts`, `cli/test/{git_commit,collaboration_concurrency}.test.ts`. Depend on DR09. Run in temporary Git repositories with no inherited user config.

- **D16 · High.** `cli/src/git.ts:326–359` sends owned names as patterns to Git. Modify tracked `[id].tsx`, `i.tsx` and `d.tsx`, commit only the first. The commit contained the intended file but both siblings became staged. Use literal path handling for owned paths in both add and commit, keeping intentional exclusion patterns separate. Assert identical sibling index entries and unstaged content. Include spaces, brackets, wildcard characters and a leading dash.
- **D17 · Medium.** `cli/src/git.ts:333–343` compares quoted, trimmed, repository-relative Git output with workspace-relative input. Staging only `café.txt` under default quoting or staging `dir/file` with workspace `dir` and owned path `file` each produced CONFLICT_UNOWNED_STAGED. Use NUL-delimited literal names in one coordinate system. Require both to succeed. Preserve whitespace, reject genuinely unrelated staged paths including ones outside the workspace, and refuse when staged enumeration fails.

### DR11 · Preserve file bytes across review and revert

**Write boundary** — `cli/src/{file_diff,core/session_diff}.ts`, `cli/test/{session_diff_review,sidecar_steering_diff}.test.ts`. Depend on DR09.

- **D21 · High.** `cli/src/file_diff.ts:30–38,56–60` and `cli/src/core/session_diff.ts:169–201,779–784` decode bytes with replacement before comparing, hashing or restoring. Changing hex 81 0a to 82 0a produced no change. After overwriting 81 0a with valid text, revert reported REVERTED but wrote ef bf bd 0a. Use raw byte identity and strict UTF-8 classification. Preserve exact original bytes or explicitly refuse before writing when restoration is unavailable. Verify disk bytes after restart, malformed sequences, a genuine replacement character, UTF-8 BOM, CRLF, binary and size limits.

## Batch 7. Correct composite actions

### DR12 · Preserve the CLI outcome and its evidence

**Write boundary** — `action/action.yml`, `action/verify/action.yml`, `cli/test/{examples,verify_action}.test.ts`. Run extracted step bodies with fixture CLIs and the [GitHub Bash invocation](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#jobsjob_idstepsshell) on Node 22 and 24. No live workflow submission is required for these regressions.

- **D18 · High.** At `action/action.yml:78–92` and `action/verify/action.yml:99,135–162`, inherited errexit stops the step before status capture. The existing tests use plain Bash at `cli/test/examples.test.ts:84` and `cli/test/verify_action.test.ts:205`. With `bash --noprofile --norc -eo pipefail` and a BLOCKED fixture returning 3, verify exited 3 despite fail-on-blocked=false and wrote no outputs. Plain Bash returned 0 with blocked=true. Run also lost all outputs on failure. Explicitly capture the CLI status in a conditional. Check codes 0–3, both blocked policies, malformed results, summaries and output propagation. Only a confirmed BLOCKED with exit 3 may take the opt-in exception.
- **D19 · Medium.** `action/action.yml:79` and `action/verify/action.yml:100–103,144` share fixed paths across steps. Two runs in the same runner temp directory changed the first result's task ID to the second. Allocate a fresh default result and receipt location for each invocation. Test repeated successes and success followed by an early usage error. The original artifact must remain readable and the failed verify must not advertise an old receipt. Preserve explicit receipt destinations and define how to recognize a newly written receipt.

## Batch 8. Bound diff computation

### DR13 · Limit retained Myers trace memory

**Write boundary** — `cli/src/file_diff.ts`, `cli/test/{sidecar_steering_diff,session_diff_review}.test.ts`. Follow DR11. Exercise both per-operation and session reviews.

- **D20 · High.** `cli/src/file_diff.ts:10–12,96–105,124–125` retains a full typed array for every edit distance. Instrumenting slice sizes on two disjoint 1,000-line inputs measured 2,001 arrays totaling 32,032,008 bytes. At the accepted 20,000 lines per side, the same formula gives 12,800,640,008 bytes before overhead. This is a projection. Do not allocate it in a test. Set a deterministic trace budget before allocation, then use a bounded fallback with accurate replacement counts. Test the fallback via a small injected budget or an allocation counter, large similar inputs, no-op edits, disjoint inputs and final-newline changes. Assert output reconstructs the target and the full trace stays within budget.

## Batch 9. Make search results reliable

The audit built `harness-core` from the pinned source with `cargo build --manifest-path core/Cargo.toml --offline --locked --bin harness-core`. Reproduce each case with `harness-core --files-only -w "$fixture" call --tool NAME --args JSON` and compare the response with a hand-authored manifest. Run `cargo test --locked --manifest-path core/Cargo.toml --bin harness-core` for these binary modules in addition to library tests. No provider is needed.

### DR14 · Respect path components in glob matching

**Write boundary** — `core/src/search.rs` and its unit tests. Keep the advertised examples at `cli/src/core/capability_definitions/fs.ts:165–177` as controls.

- **D22 · Medium.** `core/src/search.rs:240–263` converts every star independently. In a fixture with root.ts, src/sub.ts and src/deep/sub.ts, `**/*.ts` missed root.ts, while `src/*.ts` included the deeper file. Require all three for the first pattern and only src/sub.ts for the second. Check zero-directory recursion, single-character wildcards, basename-only `*.ts`, literal substrings, ignored files and the result cap.

### DR15 · Make the trigram filter consistent with matching

**Write boundary** — `core/src/trigram.rs` and its unit tests.

- **D23 · Medium.** `core/src/trigram.rs:127–132,144–163,195–218` applies ASCII lowercase to index keys but Unicode lowercase to final comparisons. A file containing École matched é and École. Searching école examined zero candidates. Require the same results as direct lowercase substring scanning for short and long queries, mixed-case accents and case mappings that change byte length. Keep path restrictions and existing index budgets. A bounded fallback is preferable to silently discarding a possible match.

### DR16 · Preserve actual source declarations

**Write boundary** — `core/src/{search,cst}.rs` including tests. Follow DR14. The tool contracts are `cli/src/core/capability_definitions/code_search.ts:55–63,85–96,118–125`. Test named and unfiltered searches, single-file and directory CST scans and the generated outline where applicable. Keep source read bounds. Any new parser dependency requires a separate manifest claim and review.

- **D24 · Medium.** `core/src/search.rs:327–332` and `core/src/cst.rs:81–86` expect async before export. Both search_symbols and cst_symbols missed `export async function fetchData() {}` while finding an ordinary exported function. Require the correct name, kind, line and exported visibility, including default async exports. Preserve Rust pub async and Python async def.
- **D25 · Medium.** At `core/src/search.rs:362–387` and `core/src/cst.rs:88–108`, both tools reported a TypeScript function inside a block comment. Put identical declarations in a comment, a multiline string and live code. Return only the live declaration with the right line. Verify the outline uses the same decision.
- **D26 · Medium.** `core/src/cst.rs:122–148` consumed a following function as part of a semicolon-free TypeScript alias. Place `export type Label = string` on line 3 and `export function after() {}` on line 4. The alias signature included both and after disappeared. Require separate records and ranges 3–3 and 4–4. Preserve genuine multiline signatures, including lookahead at EOF.
- **D27 · Medium.** `core/src/cst.rs:78,165` initializes scope to None and never updates it. A Python method nested under class Owner returned null scope. Require the enclosing class for the method, correct nested scope and a reset on dedent. Test two classes with the same method name. Top-level declarations remain unscoped.
- **D28 · Low.** `core/src/cst.rs:89–102,149–153,245–251` admits a documentation opener then excludes every line starting with a block opener. A single-line `/** Public entry */` immediately before an exported function returned null doc_comment. Require the complete text without delimiters in CST and its first line in the outline. Cover multiline first and last lines, ordinary comments, intervening code and existing Rust documentation.

## Batch 10. Preserve literal diff content

### DR17 · Distinguish text from transport truncation

**Write boundary** — `core/src/unified_diff.rs`, `core/src/bin/nexus_tui/diff_view.rs`, `cli/src/{protocol,sidecar}.ts`, `cli/test/sidecar_steering_diff.test.ts`. Hold `FILE_cli_src_sidecar.ts`. Review protocol compatibility before changing any wire field. Run Rust library and TUI diff tests plus the CLI sidecar diff tests.

- **D29 · Medium.** `core/src/unified_diff.rs:150–160` treats text resembling the suffix generated at `cli/src/protocol.ts:513` as metadata. Compiling the exact parser and passing a complete one-line replacement with added text `…[truncated 5 chars]` produced an empty added row and a false truncation warning. Preserve literal content and suffixes on context, added and removed lines. Where the producer knows it clipped output, communicate that separately or use unambiguous framing. Preserve genuine clipping feedback covered at `core/src/bin/nexus_tui/diff_view.rs:1596–1621`. Test old and new producer/consumer combinations and retain safe terminal rendering.

## Batch 11. Repair legacy benchmark evaluation

**Immediate priority with batches 1 and 6.** Block reliance on legacy benchmark scores until this batch passes. These defects apply to file-based `nexus eval` at `cli/src/index.ts:1564–1566,1606–1616`. Assess versioned dataset evaluation separately. The candidate binding requirement appears at `docs/DEC02_ARCHITECTURE_DECISION_RECORD.md:37`.

**Common test fixture and boundary.** All three slices modify `cli/src/evaluator.ts` and `cli/test/evaluator.test.ts` serially. For each, run evaluator, evaluator diagnostic redaction and eval CLI tests. The audit invoked BenchmarkEvaluator.evaluateInstance with actual Git worktrees, agent construction, candidate hashing and receipt logic. The model turn was replaced by a deterministic no-op or file edit. The command bridge counted calls and returned a synthetic execution envelope when invoked. Recreate this in a temporary repository with no credentials and restore all test doubles after each case. A tracked change with one passing test was the positive control. Repeat final checks with an actual local fixture verifier in the normal sandbox.

### DR18 · Acquire and release the correct workspace

- **D30 · High.** `cli/src/evaluator.ts:163–184` silently reuses the operator checkout after worktree creation fails. Make the fixture's `.nexus/worktrees` a regular file. A stub turn wrote a marker into the original checkout. Require an ERROR row, zero agent dispatches, no receipt, no change to tracked or unrelated untracked files, branch or index. Cover a non-Git directory and a failed second setup attempt. Do not run in place.
- **D31 · High.** `cli/src/evaluator.ts:165–170,188` falls back to HEAD for an unavailable base while displaying the requested ref. A nonexistent ref still dispatched on HEAD. Reject unresolvable bases before dispatch. Resolve a valid ref once to an immutable commit, verify the isolated HEAD and use that same commit for diffing. Test an older commit, a moving branch, a missing ref and omitted base.
- **D32 · Medium.** At `cli/src/evaluator.ts:184–186,296–302`, construction precedes the cleanup scope. With maxSteps set to zero, construction threw and `git worktree list` still contained the evaluation checkout and branch. Validate early, cover all acquired resources in cleanup, and report disposal failures. Test initialization failure, cancellation and a thrown shutdown. Compare worktree and branch lists before and after. Never delete a foreign worktree.

### DR19 · Require evidence before awarding a pass

- **D33 · High.** `cli/src/tester.ts:821–831` returns a failed result for no verifier. `cli/src/evaluator.ts:249–264` treats that condition as passing and exempts it from the change requirement. A no-op with zero verifier calls returned RESOLVED, PASSED and an empty patch. A changed candidate with exit 0 and TAP explicitly reporting zero tests also passed. Require a valid candidate delta, successful execution and evidence of actual tests before issuing a passing benchmark receipt. Cover no command, empty suite, all skipped, timeout, nonzero exit, missing identity and a real positive result. Assert the receipt store and summary counts together.
- **D34 · High.** `cli/src/evaluator.ts:228–242` ignores errors applying the supplied gold test patch. A malformed patch, tracked change and unrelated passing test produced RESOLVED. Treat either check or apply failure as an evaluation error, record a sanitized reason, and issue no passing receipt. Verify malformed, stale and valid patches. Ensure the specified tests are exercised, exclude injected tests from the candidate delta and preserve the original checkout.

### DR20 · Report the whole candidate delta

- **D35 · Medium.** `cli/src/evaluator.ts:208–222,263–275` prefers committed changes and falls back to a worktree diff. With no explicit base, one committed change followed by a working edit reported only the later edit. A new untracked file alone yielded an empty patch, PASSED receipt and UNRESOLVED result. Compare the frozen base with the final pre-test candidate, including intended untracked additions and staged, unstaged, committed, deleted and renamed files. Exclude Nexus state and gold tests. Test explicit and omitted bases, no-op and unavailable diff. Replay the reported patch on a clean copy and compare with the candidate. Surface errors instead of collapsing them into an empty patch.

## Batch 12. Preserve provider completion semantics

Use only synthetic transport fixtures for regression work. Record method, message, receipt and retry count. The audit used a loopback fixture serving static JSON with no model or external calls for D36 and D37, and invoked the local TypeScript parser for D38. Verify the same contract for streamed and buffered data. These checks give no live-provider qualification.

### DR21 · Preserve missing and refused finish states

**Write boundary** — `cli/src/{client,protocols/gemini}.ts`, `cli/test/{gemini_protocol,cloud_providers,client_robustness}.test.ts`. Hold `FILE_cli_src_client.ts`. Run these suites plus provider fixes and Bedrock client tests.

- **D36 · High.** `cli/src/protocols/gemini.ts:119–123,168–177` maps a candidate with no finishReason to a normal stop. The stream path at lines 215–221 reports incomplete. The local requirement at `docs/v1.3.2/PLAN.md:191` requires a finish reason. A static text candidate with the property omitted returned an ordinary assistant message and a completed receipt. Require incomplete or malformed output with no success receipt. Check STOP, MAX_TOKENS, a blocked prompt with no candidate, malformed function call and transport truncation separately.
- **D37 · High.** `cli/src/client.ts:2545–2562` handles incomplete and length but drops native refusal metadata. A candidate ending in SAFETY produced exactly the same text, role and completed receipt as STOP. The parser already distinguishes these outcomes at `cli/src/protocols/gemini.ts:117–123`. Require an observable refusal distinct from normal completion, preserving permitted user-facing refusal text. Avoid retry or provider failover. Confirm no actionable tool calls survive a refusal. Exercise a text-bearing refusal, an empty refusal and ordinary completion for each native adapter with a refusal state.

### DR22 · Validate Responses terminal status

**Write boundary** — `cli/src/protocols/openai_responses.ts`, `cli/test/{provider_fixes,cloud_providers}.test.ts`. Follow DR21 for the shared tests.

- **D38 · High.** `cli/src/protocols/openai_responses.ts:107–122,141–156` maps queued, in_progress, cancelled and absent status to stop on a text fixture. A response.incomplete event without nested status also returned stop because the event name was discarded. Require affirmative completion evidence before returning a complete answer. Preserve incomplete event semantics even with missing or conflicting fields. Cover failed, cancelled, pending, unknown, truncated, filtered and complete responses. Reject inconsistent terminal data. Verify no partial result counts as success and retain the existing completed-output fallback.

## Batch 13. Repair CI test accounting

### DR23 · Include every failing worker in the flake report

**Write boundary** — `scripts/flake_report.mjs`, `cli/test/flake_report.test.ts`, and if needed `cli/scripts/{test_shards,run_tests,run_tests_driver}.mjs`. Run the flake report, driver and shard fixtures on Node 22 and 24. Use saved or synthetic job logs without contacting CI.

- **D39 · Medium.** `.github/workflows/ci.yml:221–231` combines output from two concurrent processes. `cli/scripts/test_shards.mjs:121–130,158–184` inherits their output streams. `scripts/flake_report.mjs:29–39` intentionally parses only the last failure summary. Running the real sharder on two one-test files that each failed printed both summaries but parseFailingTests returned only failure alpha, dropping failure beta. Distinguish worker summaries from nested test output, for example with explicit per-worker records. Preserve unrelated nested noise suppression and legacy single-summary support. Reverse worker completion order, interleave summaries and repeat a failure across two simulated reruns. Both names must contribute once per run and the flake budget must catch either.

### DR24 · Include omitted evaluator tests in the maintained suite

**Write boundary** — `cli/scripts/test_shards.mjs`, `cli/test/test_shards.test.ts` and, if needed for safe fixture placement, `eval/isolate.test.mjs`. Coordinate with DR23. Test both Node versions.

- **D40 · Medium.** `cli/scripts/test_shards.mjs:14–24` omits `eval/{cleanup,isolate,model_proxy,run_matrix}.test.mjs`. None had a maintained wrapper or separate workflow invocation at this SHA. By contrast, `cli/test/tool_grammar_matrix.test.ts:2` imports its matching suite. All 11 omitted tests passed when invoked from cli with isolated HOME on Node 24.11.1. One runtime-root case refused the earlier archive under /tmp, as protection requires. Run in a compatible fixture location without loosening policy. Add coverage comparing maintained test files with the union of selected shards and explicit wrappers, accounting for exclusions with reasons. Verify each file runs exactly once across four shards per Node version and a deliberate failure in a disposable fixture returns a nonzero result.

## Batch 14. Parse capacity feedback accurately

### DR25 · Identify the worker limit without guessing

**Write boundary** — `cli/src/core/provider_recovery.ts`, `cli/test/{provider_recovery,provider_recovery_agent}.test.ts`. Run both test files using the existing fake clock and scripted local transport. This is a release-branch finding. The helper is absent from main at `272b3c46b`.

- **D41 · Medium.** `cli/src/core/provider_recovery.ts:96–102` matches digit prefixes and labels the first generic context count as the worker window. With synthetic rejection strings the helper returned 262 for “maximum context length is 262,144 tokens”, 512 for “maximum context length is 512k tokens” and 10000 for “context length (10000) exceeds the available context size (4096 tokens)”. `cli/src/core/run_turn.ts:947–953` uses the result ahead of admission metadata. Parse complete unambiguous counts, prefer explicit capacity over requested length, and return undefined for unsupported or ambiguous notation. Preserve structured n_ctx and plain decimal controls at `cli/test/provider_recovery.test.ts:379–390`. Verify the actual retry budget and final guidance, one retry at most, and removal of the cap on the next turn.

## Batch 15. Report Git diffs faithfully

**Write boundary for both slices** — `cli/src/core/session_diff.ts`, `cli/test/session_diff_review.test.ts`. Serialize after DR09–DR11. Test the tracker and the rendered review, comparing both working and base scopes with Git's NUL-delimited path and status output. In a six-path fixture the tracker returned four entries and no errors in each scope. The following tests isolate why.

### DR26 · Use exact file identities

- **D42 · High.** `cli/src/core/session_diff.ts:305–346` only emits a block when it finds a key in the text or rename headers. Changing bytes from 61 00 62 to 61 00 63 and changing a separate script's mode from 100644 to 100755 both appeared in Git and disappeared from the review. Include both entries with accurate binary or mode metadata, no invented text edits and correct file counts. Test additions, deletions, pure mode changes and renames.
- **D43 · Medium.** `cli/src/core/session_diff.ts:316–338,933–948` treats Git's display quoting as part of the path. On default Git settings tracked café retained quotes, the b/ prefix and octal escapes. Untracked añ got an escaped path and empty diff despite a one-line file. Keep raw path identities separate from terminal formatting. Assert exact disk and ledger lookups for both names, literal quotes, tabs, trailing spaces and nested workspaces. Include core.quotePath on and off. Report any unrepresentable path explicitly.

### DR27 · Parse hunk bodies without rewriting them

- **D44 · Medium.** `cli/src/core/session_diff.ts:314–338` interprets hunk lines as file headers. Replace old with the literal line `++ /dev/null`. Both scopes reported the existing file as deleted. Interpret headers only in the metadata section. Verify literal plus and minus variants, multi-hunk payloads, real creation and deletion, and unchanged path identity.
- **D45 · Medium.** `cli/src/core/session_diff.ts:342–346` trims the entire diff block. Replacing original with after followed by three spaces and LF displayed a final added line with no spaces. Preserve all payload characters, removing only known framing. Compare trailing tabs, a final context line, an all-space line, newline markers and trailing-space-only edits against the source diff.

## Batch 16. Coordinate install and recovery

### DR28 · Serialize launcher updates

**Write boundary** — `install.sh`, `cli/src/{upgrade,upgrade_journal}.ts`, `scripts/installer-smoke.sh`, `cli/test/{upgrade,upgrade_transaction_recovery}.test.ts`. Specify one prefix lock protocol with the existing upgrade, recovery and uninstall owners. Exercise both orderings with a child process paused after acquisition and before journal creation. Verify unchanged launcher, package, journal and foreign lock on contention. Test release after failure, retry and interrupted ownership. Preserve existing stale-owner checks.

- **D50 · High.** `install.sh:300–324,508–523,588–623` reads the journal once. A local archive installed and switched the launcher with a live PID in `.upgrade.lock` and no journal. Upgrade acquires that lock at `cli/src/upgrade.ts:1047–1091`. Acquire exclusive ownership before reading mutable installation state and hold it through activation. Cover archive, single binary and force.
- **D54 · High.** The journal-free branch at `cli/src/upgrade.ts:945–1005` selects and swaps without taking the recovery lock used at `cli/src/upgrade_journal.ts:484–522`. With healthy synthetic 1.2.4 and 1.2.3 runtimes and a live lock, rollback reported success and changed the active version to 1.2.3. Serialize selection and swap, recheck the journal under ownership and avoid double acquisition on journal-backed rollback.

### DR29 · Remove only requested and owned resources

**Write boundary** — `cli/src/uninstall.ts`, `cli/test/uninstall.test.ts`. Follow DR28. Run real filesystem tests in a disposable home with separate package and state sentinels.

- **D51 · Medium.** `cli/src/uninstall.ts:256–267` rejects a linked configuration parent even with purge false. Both modes reported that state purge was refused. Check state targets only for purge. Confirm ordinary uninstall removes the verified package and preserves linked settings. Purge must still refuse before mutation.
- **D53 · Medium.** Acquiring and releasing the permanent reclaim guard at `cli/src/upgrade_journal.ts:434–457,503–522` left `.upgrade.lock.guard`. Uninstall rejected it as unknown at `cli/src/uninstall.ts:206–233`. Specify how to retain the validated permanent guard and its parent without the false concurrent-upgrade error at lines 282–287. Test recovery followed by uninstall, active contention, an unrelated entry and an invalid guard. Never unlink a guard used by another owner.

## Batch 17. Make installation repeatable

### DR30 · Resolve the requested prefix once

**Write boundary** — `install.sh`, `scripts/installer-smoke.sh`, `cli/test/install_policy.test.ts`. Follow DR28. Use offline fixtures and fresh profiles. Assert command resolution from a second working directory after two runs.

- **D46 · Medium.** `install.sh:7–9,67–86,157–158,353–357` copies a single binary under the flag prefix but writes the initial default bin directory to both Bash and GITHUB_PATH. Derive every destination after option parsing. Test default, environment, both flag forms and flag precedence.
- **D48 · Medium.** `install.sh:508–510,594–609,619–631` installed into a relative prefix and announced success, then exited 127. The symlink repeated the prefix relative to its own bin directory. Use an absolute prefix consistently in the launcher and provenance or reject before mutation. Require a working version probe before announcing success.
- **D49 · Medium.** `install.sh:89–101,125–149` interpolates the bin directory as unquoted shell text. With a space in the prefix, sourcing the generated Bash profile produced an invalid identifier and command lookup failed. Encode the path as one literal argument for each supported shell. Test Bash, Zsh and fish for spaces, existing PATH preservation and duplicate entries.

### DR31 · Align verification and managed installation

**Write boundary** — `install.sh`, `scripts/installer-smoke.sh`, `cli/test/{install_policy,uninstall}.test.ts`. Follow DR29 and DR30. Test a complete synthetic archive and variants with one input changed. Preserve the old launcher and package on rejection.

- **D47 · Medium.** `install.sh:481–495` warned that checksum verification was skipped for a local archive without a sidecar and then reported a verified checksum. Keep digest calculation, successful comparison and attestation as independent outcomes. Assert the full output for absent, matching and mismatched checksums.
- **D52 · Medium.** `install.sh:557–564,594–617` accepted a checksummed archive without MANIFEST.sha256 and wrote managed true. Both uninstall modes failed with ENOENT at `cli/src/uninstall.ts:48–49`. Require a complete uninstall-compatible manifest before managed activation. Exercise missing and incomplete inventories, same-version reuse and a successful install-to-uninstall round trip. Preserve the standalone binary contract.

## Batch 18. Compare release versions exactly

### DR32 · Validate tags and preserve numeric ordering

**Write boundary** — `cli/src/upgrade.ts`, `cli/test/upgrade.test.ts`. Follow DR28. Pin tag rules separately from the annotated version strings accepted from installed launchers.

- **D55 · Low.** `cli/src/upgrade.ts:160–225,570–573,615–624` accepted `v1.2.3-rc..1` in both tag validation and parsing. Consecutive numeric prerelease components 9007199254740993 and 9007199254740992 compared equal, yielding a false no-op. Reject empty identifiers and invalid leading zeros. Preserve exact numeric order or explicitly reject unsupported ranges before comparison. Test both orderings, stable precedence, ordinary RC versions and the resulting upgrade action.

## Batch 19. Bind packages to build inputs

Serialize changes to `cli/test/multiplatform_packaging.test.ts` across these slices. Use synthetic package roots for negative cases. Run the three distribution test files from the audit baseline and compare the final staged tree with a clean build. Keep Linux host, Linux container and macOS results distinct.

### DR33 · Locate and identify native outputs

**Write boundary** — `scripts/package-linux.sh` and the shared test file. Both findings follow from the host build branch. The container branch specifies its own platform and target directory.

- **D59 · Medium.** `scripts/package-linux.sh:77–78,92` invokes Cargo with the inherited environment then reads both binaries from core/target/release. An isolated CARGO_TARGET_DIR leaves that location absent or stale. Resolve the actual outputs from the build. Seed different fixtures in the default and selected targets and assert exact staged hashes for both binaries. Repeat with an empty default target.
- **D60 · Medium.** `scripts/package-linux.sh:18–31,77–78,114–118,149–155` selects archive name and platform metadata from NEXUS_TARGET_ARCH while host Cargo builds natively by default. An x86 host requesting ARM can label x86 binaries as ARM. Require native agreement or an explicitly supported cross-build and verify both machine types before staging. Test mismatched host, mixed binaries and matching native pairs. The ARM job at `.github/workflows/release.yml:131–147` uses a matching runner. No published mismatch was observed.

### DR34 · Build a fresh, complete file inventory

**Write boundary** — `scripts/{package-linux,package-macos,installer-smoke}.sh`, `cli/package.json`, `cli/test/build_identity.test.ts` and the shared test file. Follow DR30, DR31 and DR33.

- **D56 · Medium.** `scripts/package-linux.sh:249` and `scripts/package-macos.sh:144` use whitespace-delimited xargs. The Linux pipeline split `lib/release notes.txt` into two absent paths, exited 123 and left an empty manifest. The smoke fixtures repeat the pattern at `scripts/installer-smoke.sh:174,228`. Preserve complete relative names and deterministic byte order on both platforms. Exclude only the generated root manifest. Verify spaces, quotes, nested same-name files and a round trip through both checksum tools and uninstall.
- **D58 · Medium.** `cli/package.json:21` emits into existing dist. `scripts/package-linux.sh:54–55,83` and `scripts/package-macos.sh:49–57` then copy the entire directory. A synthetic obsolete JS file survived the real CLI build and appeared in a copy made with the staging command. Build into fresh output and compare sorted paths and hashes for clean and reused workspaces after deleting a source module and data file. Retain current declarations and runtime data.

### DR35 · Render the correct Homebrew formula

**Write boundary** — `scripts/render-homebrew-formula.mjs`, `packaging/homebrew/nexus-code.rb.tmpl` and the shared test file. Follow DR34.

- **D57 · Medium.** `scripts/render-homebrew-formula.mjs:48–61,155–161` falls back to the first row after a failed filename search. A two-row checksum list containing only unrelated names exited zero and inserted the first digest for Linux x86_64. Require a unique matching named entry or a single bare digest. Test absent and conflicting names, a matching later row, binary markers and direct digests. Assert no output replacement on failure.
- **D61 · Low.** `packaging/homebrew/nexus-code.rb.tmpl:5` declares only MIT. The formula installs the combined package, whose component metadata at `cli/package.json:41` and `core/Cargo.toml:6` lists MIT and Apache-2.0 respectively. `scripts/stage-package-license.sh:7–8` copies both texts. Reflect both components in the rendered metadata and test the formula alongside both staged license files.

## Batch 20. Isolate SDK turn events

### DR36 · Correlate stream events with their originating request

**Write boundary** — `cli/src/{nexus_client,sidecar_client}.ts`, `cli/test/{nexus_client_turns,sidecar_client}.test.ts`. Preserve public API compatibility. Exercise the actual two client layers with in-memory protocol streams. Check the single-turn contract at `docs/v1.4.0/SDK.md:198,363`.

- **D62 · High.** `cli/src/sidecar_client.ts:393–405` settles by request ID but also emits every event. `cli/src/nexus_client.ts:145–156,168–185` ends on any turn result. With lib-2 active, a stale delta and result for another turn followed by the real result yielded only the stale pair. If the real result never arrives, finalization also waits on the unresolved prompt. Bind events to the actual submitted turn ID before queueing, including approvals and failures. Test wrong IDs, late duplicates, real terminal ordering and subsequent reuse.
- **D63 · Medium.** Concurrent gate inspection is supported by `cli/src/sidecar.ts:323–336`. The reply resolved gateStatus and also became the first item of streamTurns because the exclusions in `cli/src/nexus_client.ts:71–73,145–146` omit gate replies. Route unrelated request replies and errors only to their callers. Test successful and failed gate inspection before the first delta and between deltas. Confirm neither consumes turn buffer space.

### DR37 · Surface protocol failures through the high-level client

**Write boundary** — `cli/src/{sidecar_client,nexus_client,protocol}.ts`, `cli/test/{sidecar_client,nexus_client_turns,nexus_client_lifecycle}.test.ts`. Follow DR36. Keep the low-level parser's ability to read subsequent lines at `cli/test/sidecar_client.test.ts:54–81`. Specify the high-level PROTOCOL_ERROR contract at `docs/v1.4.0/SDK.md:142,306`.

- **D67 · Medium.** `cli/src/sidecar_client.ts:163–170,355–369` emits protocol-error for invalid input. `cli/src/nexus_client.ts:115–132,158–176` misses it. Invalid JSON followed by a valid terminal frame resolved runTask as completed. A discarded sole reply can leave a pending request waiting indefinitely. Reject affected high-level operations promptly, settle queued reads and clean up listeners. Cover malformed, oversized and wrong-version input during initialization and a turn.
- **D68 · High.** `cli/src/sidecar_client.ts:377,397–406` accepts a matching result without validating its payload. A turn containing an empty object and no line resolved runTask with undefined execution, outcome and finalResponse at `cli/src/nexus_client.ts:115–127`. Validate required fields and supported values against `cli/src/protocol.ts:237–249` before resolving or yielding. Cover missing fields, wrong types, unsupported outcomes and additive optional fields, and preserve all valid execution/outcome combinations.

## Batch 21. Settle SDK cancellation and results

### DR38 · Support cancellation during a pending read

**Write boundary** — `cli/src/nexus_client.ts`, `cli/test/nexus_client_turns.test.ts`. Follow DR37. Use explicit synchronization on prompt submission, cancellation and late result delivery. Check listener removal and single-turn ownership after each case.

- **D64 · High.** The async generator at `cli/src/nexus_client.ts:136–137,176–186` queues return behind a pending next. Calling return while waiting for the first event sent no cancel and did not settle until the fixture supplied a result. A silent turn can keep running indefinitely. Make return interrupt the outstanding wait and issue cancellation without another frame, while keeping the client busy until the sidecar settles. Test a silent child, a stalled second read, break after a delta and return after completion.
- **D65 · Medium.** `cli/src/nexus_client.ts:148–152,167,180` reissues cancel for every excess frame and again on cleanup. A synchronous burst of 1,100 deltas and one terminal event with one pending read produced 846 cancel commands. Latch the first overflow, discard later frames for that iterator and send one cancellation. Assert bounded buffering, one PROTOCOL_ERROR, a clean following turn and the exact 256-event boundary.

### DR39 · Preserve session deliverable identity

**Write boundary** — `cli/src/nexus_client.ts`, `cli/test/{nexus_client_turns,nexus_client_lifecycle}.test.ts`. Follow DR38. Keep the existing public result shape.

- **D66 · Medium.** `cli/src/nexus_client.ts:105,125,480–488` reads caller-owned options after the sidecar has been configured at `cli/src/sidecar_client.ts:494`. Replacing the array after connection made the task report next.txt although the spawner received first.txt. Snapshot configured files when connecting and return independent copies. Test replacing the property, changing the original array in place, mutating an earlier result and the absent option.

## Batch 22. Make batch commands consistent

### DR40 · Cancel paused batches without restarting work

**Write boundary** — `cli/src/batch.ts`, `cli/src/core/{operation,operation_runner}.ts`, `cli/test/batch_lifecycle.test.ts`. Keep ordinary driver startup inert for paused jobs.

- **D69 · Medium.** `cli/src/batch.ts:342–365` invokes the runner with an already aborted signal. `cli/src/core/operation_runner.ts:267–270,470–471` returns a paused operation before checking cancellation. A real store round trip through pause and cancel returned PAUSED and persisted PAUSED. Implement explicit safe cancellation under the operation lock. Verify CANCELLED after reopening, zero executor calls, repeat cancellation, explicit resume and refusal for unsettled units. Exercise budget pauses and user pauses.

### DR41 · Validate effective batch configuration

**Write boundary** — `cli/src/{batch,batch_spec,batch_command}.ts`, `cli/test/{batch_spec,batch_lifecycle,batch_provider_neutral}.test.ts`. Include `cli/src/core/{job_runner,job_worker}.ts` and `cli/test/runner_lifecycle.test.ts` for detached discovery. Follow DR40. Drive validation and execution with the same JSON. Use a local catalog stub and scripted executor.

- **D70 · Medium.** `cli/src/batch_spec.ts:24–32` accepts generic operation IDs using `cli/src/operation_cli.ts:244–246`. Both batch- alone and 155 unprefixed letters passed the validate command at `cli/src/batch_command.ts:148–152` and failed the prefix rule at `cli/src/batch.ts:122–125,205–207`. Validate the normalized suffix in one place before reporting success. Cover absent IDs, empty suffix, 154 and 155 letters and already-prefixed IDs up to 160 characters.
- **D71 · Medium.** The batch schema at `cli/src/batch_spec.ts:12,24–32` accepts discoverCatalog. Unlike `cli/src/operation_cli.ts:440,597`, the default executor at `cli/src/batch.ts:179–184,205–210` receives only baseConfig, so refresh returns immediately at `cli/src/core/operation_runner_execution.ts:1264–1266`. Detached jobs likewise retain the input at `cli/src/core/job_runner.ts:84–100` and omit the setting at `cli/src/core/job_worker.ts:181–194`. Honor the explicit setting and specify resume behavior, or reject unsupported configuration during validation. Test true, false, omitted and consecutive specs using one orchestrator. Ensure validation never contacts a provider.

## Batch 23. Preserve job evidence and resume outcomes

### DR42 · Make resume durable and observable

**Write boundary** — `cli/src/{background_cli,core/job_runner,core/runner_store}.ts`, `cli/test/{background_cli,runner_lifecycle,runner_store}.test.ts`. Use disposable runner roots and stand-in workers. Serialize the shared test file with DR41. Specify recovery for each persisted intermediate state. Record any schema change and its compatibility decision before implementation.

- **D74 · High.** `cli/src/core/job_runner.ts:463–469` renames the current receipt before committing QUEUED and suppresses every archive error. Interrupting at the clock read before the job write left BLOCKED pointing at an absent receipt.json, with the only copy under the archive name. Preserve an accessible receipt for every terminal record and require a durable archive before requeue. Test interruption around each write, failed archiving, restart, duplicate submission and a later terminal receipt. Compare archived bytes with the original.
- **D75 · Medium.** `cli/src/background_cli.ts:478–486` accepts any change away from BLOCKED before inspecting its own refusal. Two concurrent CLI requests processed together at `cli/src/core/job_runner.ts:416–446,463–469` produced one rejection and two zero exits reporting success. A fast return to BLOCKED can also hide acceptance. Persist an acknowledgment bound to request ID and job, and use it on replay. Test simultaneous requests, immediate reblocking, delayed processing, restart and timeout. Only one request may report the transition.

### DR43 · Match receipt claims to recorded work

**Write boundary** — `cli/src/core/job_receipt.ts`, `cli/test/job_receipt_schema.test.ts`. Use existing receipt fields where possible. Exercise the schema generator, history checks and JSON and text consumers with the same records.

- **D76 · High.** `cli/src/core/job_receipt.ts:121–139,165–177,196–204` immediately returns the last unit verification in array order before checking candidate history. With a prior passing unit and a later failed operator check on the same command, the receipt said PASSED with no failure reason. Removing the prior unit yielded FAILED and VERIFIER_FAILED. Select applicable evidence by command, candidate and execution chronology. Specify an unknown result when ordering cannot be established. Test reversed unit order, later failure or timeout, pending checks, unrelated commands and a successful retry.
- **D77 · Medium.** `cli/src/core/scheduler.ts:214,773–784` allows completion with unfinished advisory work. `cli/src/core/job_receipt.ts:153–155,175–181,202–215` reported two finished units for one complete required unit and one blocked advisory unit. The COMPLETE receipt also carried EXECUTION_FAILED and a pending decision. Report the actual finished count, expose outstanding advisory work separately and reserve job-level failure reasons and actionable requests for applicable decisions. Cover blocked, dropped, waiting and completed advisory units and required failures.

### DR44 · Preserve UTF-8 in bounded job logs

**Write boundary** — `cli/src/{background_cli,core/job_worker}.ts`, `cli/test/{background_cli,runner_lifecycle}.test.ts`. Follow DR41 and DR42 where files overlap. Use local logs and a real CLI reader in isolated state.

- **D72 · Medium.** `cli/src/background_cli.ts:148–165` decodes each 64 KiB block separately. Placing the first byte of 雪 at zero-based offset 65535 preserved it in job logs but yielded replacement characters with --follow. Decode incrementally across blocks and polling cycles. Split two-, three- and four-byte characters at every boundary, including a partial final line. Compare decoded event messages in both modes.
- **D73 · Medium.** `cli/src/core/job_worker.ts:32,46–60` starts with a byte count then adds UTF-16 string lengths. Starting 6,500 bytes below the cap, four notices of 2,000 three-byte characters left the file 11,746 bytes over 16 MiB. The CLI refused the log with exit 2 at `cli/src/background_cli.ts:147,190`. Measure encoded bytes after redaction, reserve bounded space for the truncation record and avoid duplicate notices after restart. Test exact limits, mixed Unicode, appends after truncation and both readers.

## Batch 24. Preserve schedule identity and timing

Follow the schedule contract at `docs/SCHEDULES.md:43–57`. Use an injected UTC clock and temporary runner state. Test both the engine and visible status, with real worker starts replaced by recorded stand-ins. Review the schema and history policy before introducing persisted fields.

### DR45 · Enforce one active job per schedule

**Write boundary** — `cli/src/core/{job_runner,runner_store,schedule_engine,schedule_store}.ts`, `cli/src/schedule_cli.ts`, `cli/test/{runner_lifecycle,schedule_engine,schedule_cli,schedule_store}.test.ts`. Follow DR42. Verify simultaneous requests under a runner with two worker slots.

- **D81 · High.** The overlap check in `cli/src/core/schedule_engine.ts:233–238` applies to new slots. The resume path at `cli/src/core/job_runner.ts:463–469` requeues without checking siblings. With a newer job queued, resuming the older blocked job made the same schedule reach STARTING twice in one tick at lines 300–318. Both stand-in spawn callbacks ran. Enforce the invariant on resume and dispatch, including replay and restart. Check an active sibling, a queued sibling, simultaneous resumes, unrelated schedules and normal resume after settlement. Preserve a refused job's receipt.
- **D79 · Medium.** `cli/src/schedule_cli.ts:141–148,183–190,205–215` permits reuse of a removed name and retains jobs. `cli/src/core/schedule_engine.ts:129–138` associates jobs by name alone. A new hourly schedule with a different task immediately inherited COMPLETE and a pointer to the old job before its first slot. Bind jobs to the schedule instance across status, overlap checks, delivery and recovery. Test same-name recreation with both active and terminal history and different workspaces. Retain independent access to old jobs.

### DR46 · Refresh schedule delivery after a job resumes

**Write boundary** — `cli/src/core/{schedule_engine,schedule_store}.ts`, `cli/test/{schedule_engine,schedule_store}.test.ts`. Follow DR45. Compare the current terminal job, its receipt, the latest pointer and the stored outcome.

- **D78 · Medium.** `cli/src/core/schedule_engine.ts:144–165` skips delivery if the pointer already names the job. After BLOCKED, resume and COMPLETE for that same job, the pointer and lastOutcome still said BLOCKED. Identify the terminal attempt and receipt, reconcile partially persisted delivery and update only the applicable latest result. Test reblocking, a changed integration branch, an interruption between pointer and schedule writes, repeated ticks and a newer missed-slot outcome.

### DR47 · Keep slot selection independent of reporting limits

**Write boundary** — `cli/src/{schedule_cli,core/schedule_engine,core/schedule}.ts`, `cli/test/{schedule,schedule_cli,schedule_engine}.test.ts`. Follow DR46 and DR07. Preserve bounded scans, clock-step handling, catch-up policy and the lower-bound convention at `cli/test/schedule_engine.test.ts:182–191`.

- **D80 · Medium.** `cli/src/schedule_cli.ts:231–247` recomputes the cursor even for an enabled record. Running schedule resume on an active hourly schedule whose next slot was one hour overdue advanced its cursor by two hours with no job or missed gap. Reject or leave an already enabled schedule unchanged. Test overdue, future, genuinely paused, exhausted and one-shot records. Confirm the next normal tick still processes the overdue interval.
- **D82 · Medium.** `cli/src/core/schedule.ts:228–253` returns the last counted slot when truncated. `cli/src/core/schedule_engine.ts:185–205,233–235,285–291` then loses the actual latest slot. At exactly slot 21,000 of a five-minute schedule in report mode the engine recorded MISSED and advanced to 21,001 without submitting the on-time job. Keep historical counts capped, but determine the newest eligible slot independently. Test both policies, intervals and cron, the scan limit and one beyond it, inside and outside grace, and recovery without double dispatch.
- **D83 · Low.** `cli/src/schedule_cli.ts:27–36,149–155` always previews three recurring slots. With --max-runs 1 the CLI returned remainingRuns 1 and three upcoming timestamps. Cap the displayed preview by the remaining allowance. Verify text and JSON for one, two, unlimited and single-date schedules.

## Batch 25. Preserve MCP delivery and connection lifetime

### DR48 · Match replies to the operation sent

**Write boundary** — `cli/src/mcp.ts`, `cli/test/mcp_http_delivery.test.ts` and `cli/test/mcp.test.ts`. Specify transport selection and the success, rejection and uncertain delivery states before changing dispatch. Count actual requests on a loopback fixture.

- **D84 · Medium.** At `cli/src/mcp.ts:204–230,426–448,501–515,533–539` a POST server at the configured URL accepted direct initialization, yet connect failed when its SSE and message subpaths returned 404. The fallback for calls cannot rescue initialization. Negotiate the route before effects and reuse it for initialization, notifications, discovery, calls and cancellation. Keep legacy routes working and verify that lost replies never cause a second effect.
- **D85 · High.** At `cli/src/mcp.ts:449–461` a response for ID 99 satisfied request 1 with output “foreign”. Check the envelope and exact typed ID before accepting either success or error. Test missing IDs, string equivalents and an unrelated error. A mismatched effect reply must yield an unknown outcome after exactly one send.
- **D86 · High.** At `cli/src/mcp.ts:449–461,584–625` a matching empty result object succeeded as `{}` and a null envelope produced an ordinary failure without the uncertainty flag. Define supported result shapes, including any intentional legacy forms. Test malformed envelopes and content against valid empty content, explicit tool errors and protocol errors. Preserve uncertainty for unconfirmed effects.
- **D103 · Medium.** At `cli/src/mcp.ts:342–357` a server ping carrying the same ID as an outbound call consumed the pending entry. The client reported unknown before the actual reply arrived. Distinguish requests, notifications and replies before lookup. Answer the ping independently and verify the real reply settles the call exactly once on both streaming transports.

### DR49 · Own streams, pending requests and connections

**Write boundary** — `cli/src/mcp.ts` and `cli/test/mcp.test.ts` after DR48. Use short-lived local child processes and a controlled socket. Verify cleanup without relying on process exit to hide leaks.

- **D87 · Medium.** At `cli/src/mcp.ts:197–199,330–339` splitting 雪 after its first byte yielded three replacement characters in a successful result. Decode incrementally per stream. Test every byte boundary, split CRLF, multiple frames and decoder reset on reconnect.
- **D88 · Medium.** At `cli/src/mcp.ts:189–195,243–260,360,469–498,629–646` a child exiting after receipt left a call pending 30 ms later until the 450 ms fixture timeout. The default is 30 seconds. Drain final frames, settle remaining requests promptly on disconnect, error or socket close, clear timers and preserve uncertainty after send. Test a final reply followed immediately by exit.
- **D89 · Medium.** At `cli/src/mcp.ts:269–327,715–737,746–749,770–784` rejected initialization left a child running and successful replacement by name left the old connection open. Dispose failed attempts, retain the working connection on failed replacement and close displaced transports once. Exercise repeated load and replacement.
- **D95 · Low.** At `cli/src/mcp.ts:680,708–716,1038–1045` reload removes the manager from global tracking. Global shutdown left both injected connections active. Keep reusable managers registered while active and test reload, explicit disposal and repeated global shutdown.
- **D102 · Medium.** At `cli/src/mcp.ts:183–200` stderr is piped without a reader. A child writing 512 KiB before replying stalled with 65,536 bytes buffered at 300 ms. Draining stderr allowed initialization to complete. Consume or discard continuously with bounded retention. Verify progress under sustained logging and keep stderr out of protocol output.

## Batch 26. Preserve MCP discovery and routing

### DR50 · Return complete inventories and resource contents

**Write boundary** — `cli/src/mcp.ts` and `cli/test/mcp.test.ts` after DR49. Specify how callers learn that discovery was incomplete.

- **D90 · Medium.** At `cli/src/mcp.ts:292–320` a two-page peer exposed only page one of tools, resources and prompts. Follow each returned cursor independently. Test empty intermediate pages, repeated cursors, bounded work and second-page failure with explicit incomplete status.
- **D91 · Medium.** At `cli/src/mcp.ts:559–566` a read containing “first” and “second” returned only “first”. Empty text also falls through to serialization. Preserve all parts in order, keep single-text compatibility and cover empty text, binary and mixed results.
- **D94 · Low.** Source inspection at `cli/src/mcp.ts:279–282,1363–1366` found the client advertising 1.2.1 while `cli/package.json:3` declares 1.4.1-rc.2. Use the same build identity as the server. Capture both handshakes and compare with the running build.

### DR51 · Route by unambiguous server identity

**Write boundary** — `cli/src/mcp.ts`, `cli/src/repl.ts`, `cli/src/slash/extension_commands.ts`, `cli/test/mcp.test.ts` and `cli/test/mcp_tool_through_spine.test.ts` after DR50. Assert invocation counts per server in both registration orders.

- **D92 · High.** At `cli/src/mcp.ts:846–871,914–925` server `alpha` with tool `beta__echo` and server `alpha__beta` with tool `echo` collapsed into `mcp__alpha__beta__echo`. Only the last server received the call. Detect collisions before publication, refuse ambiguous calls with zero dispatches and keep unique existing names usable. Verify routing again after removal and reload.
- **D93 · Medium.** At `cli/src/mcp.ts:964–999,1003–1036`, `cli/src/repl.ts:1587–1632` and `cli/src/slash/extension_commands.ts:145–170` both servers listed prompt `intro` and resource `test://note`, yet lookup always selected the first. Expose a server selector in listings and retrieval. Require qualification for duplicates and test each explicit choice, unknown selectors and unique shorthand.

## Batch 27. Preserve ACP turn evidence

### DR52 · Keep receipts distinct and ordered

**Write boundary** — `cli/src/acp_stdio.ts`, `cli/src/acp/mapping.ts`, `cli/test/acp_stdio.test.ts` and `cli/test/acp_review_fixes.test.ts`. Specify identity, ordering and timeout semantics with a controllable sidecar before implementation.

- **D96 · High.** At `cli/src/acp_stdio.ts:164,419–421,598–603`, `cli/src/acp/mapping.ts:517–523` and `cli/src/acp/types.ts:122` numeric 3 and string “3” collided, as did two valid 181-character IDs with a common 180-character prefix. Four turns retained two receipts. The first interrupted turn looked completed on lookup. Allocate a unique turn identity even when a completed request ID is reused. Preserve exact RPC types on replies and verify each original receipt by ID.
- **D97 · High.** At `cli/src/acp_stdio.ts:417–421,525–527,578–609` the prompt slot reopened while the single receipt slot was occupied. With a delayed sidecar, prompt 4 finished before 3, the first receipt reply was lost and latest reverted to an empty receipt for 3 after two seconds. Serialize through receipt completion or track requests independently with monotonic latest selection. Test reverse delivery, timeout, late replies and cancellation without cross-turn attribution.

### DR53 · Drain starting sessions during shutdown

**Write boundary** — `cli/src/acp_stdio.ts` and `cli/test/acp_stdio.test.ts` after DR52.

- **D98 · Medium.** At `cli/src/acp_stdio.ts:119–137,291–311,329–346` awaiting close immediately after session creation returned with one lease and zero shutdowns. Cleanup completed within the following 100 ms. Include opening sessions in a shared close promise. Gate startup in a test and require concurrent close callers to observe zero leases and exactly one shutdown on completion. Cover startup rejection too.

## Batch 28. Report language server state accurately

### DR54 · Retain distinct progress tokens

**Write boundary** — `cli/src/lsp.ts`, `cli/test/lsp_progress.test.ts` and `cli/test/lsp_readiness.test.ts`. Exercise the scripted language server and wait through the quiet period.

- **D99 · High.** At `cli/src/lsp.ts:65,1034–1046,1335,1350` beginning numeric 1 and string “1” then ending only numeric 1 produced ready with work outstanding. Two 202-character tokens sharing the first 200 characters behaved identically. Distinct short strings correctly stayed busy. Preserve typed identity within a bounded tracker. Require both ends before readiness and test overflow, unknown ends and restart.

### DR55 · Bound results after normalization

**Write boundary** — `cli/src/lsp.ts`, `cli/test/lsp_shape.test.ts` and `cli/test/lsp_honesty.test.ts` after DR54.

- **D100 · Medium.** At `cli/src/lsp.ts:1616–1639` twenty dot-segment aliases of one range in a.ts followed by b.ts yielded only a.ts and “+1 more”. Normalize equivalent URI paths and deduplicate ranges before applying the display cap. Bound filesystem work separately. Verify both files appear, different ranges survive and omitted counts refer to distinct results.
- **D101 · Low.** At `cli/src/lsp.ts:326–332,350–362` invalid severity 3.5 displayed as an error when retained yet ranked below warnings and disappeared at the cap. String “4” became a hint. Normalize to valid integer severities or the documented error default before sorting and formatting. Test missing, fractional and string values above and below the cap alongside valid severities.

## Batch 29. Preserve file identity

### DR56 · Resolve the intended directory entry

**Write boundary** — `core/src/file_ops.rs` including tests. Run first among remaining changes in this file. Keep all fixtures in disposable workspaces and preserve existing confinement checks. Record directory entries and bytes before and after each attempt.

- **D104 · High.** At `core/src/file_ops.rs:1418–1428,1462–1471,1484–1489,1572–1606` a relative file symlink reported as a link and deleting it preserved the file. With the absolute spelling of an equivalent in-workspace link, file_info reported a regular file and delete_file removed the referent, leaving a dangling link. Require consistent metadata and unlink semantics or reject unsupported spellings before mutation. Test regular files, file links and directory links with both spellings.
- **D105 · High.** At `core/src/file_ops.rs:1474–1481` trimming and separator conversion changed which file was deleted on Linux. Requesting a name with a leading space removed its unspaced neighbor. A literal backslash name removed a nested file instead. Preserve valid native filenames or explicitly refuse ambiguous input. Test leading and trailing whitespace, literal separators, Unicode and platform-specific paths across read, write, edit and delete. Assert the other entry stays byte-identical.

## Batch 30. Preserve edit and patch bytes

### DR57 · Enforce unique edits and preserve line boundaries

**Write boundary** — `core/src/file_ops.rs` and its tests after DR56. Use the exact snippet and uniqueness contract at `cli/src/core/capability_definitions/fs.ts:106–116`. Check the reported count, digest and resulting bytes independently.

- **D106 · High.** At `core/src/file_ops.rs:944–961` non-overlapping matching accepted `aba` in `ababa` and wrote `zba` without replace_all. Both offsets are valid. Reject ambiguous single replacements without mutation, including Unicode overlaps. Specify deterministic non-overlapping application separately for explicit replace_all.
- **D107 · High.** At `core/src/file_ops.rs:952–956,987–997,1249–1270` replacing an empty target with x under replace_all turned abc into xaxbxcx. Reject empty search terms before collecting offsets or writing. Cover both modes, empty files, multibyte text and valid deletion using a nonempty target with empty replacement.
- **D108 · High.** At `core/src/file_ops.rs:1250–1283` replacing `\nb` with `\nc` in `a\r\nb\r\n` wrote `a\r\r\nc\r\n`. The raw match consumed half a terminator before replacement normalization. Match complete CRLF boundaries. Require `a\r\nc\r\n` and test leading, trailing and repeated boundaries with LF and CRLF snippets.

### DR58 · Validate delimiters in language context

**Write boundary** — `core/src/file_ops.rs` including tests after DR57.

- **D109 · Medium.** At `core/src/file_ops.rs:1002–1026,1095–1111,1355–1370` an unrelated change from `b=1` to `b=2` failed in a TypeScript file containing `const a = /[)]/;`. Recognize regular expression literals and character classes in JS and TS. Test escapes, division, comments, JSX and real unbalanced delimiters that must still fail before writing.

### DR59 · Extend DR04 with native diff round trips

**Write boundary** — `core/src/file_ops.rs` including tests. Add these cases to DR04's initial red suite and implement them there if practical. Otherwise run DR59 after DR04. Serialize with DR56–DR58 and keep independent evidence per ID.

- **D110 · Medium.** At `core/src/file_ops.rs:2014–2016,2050–2058` patching only b in `a\r\nb\nc\n` rewrote every terminator to CRLF. Preserve unchanged bytes and retain the replaced line's ending for a one-line substitution. Require `a\r\nB\nc\n`, the reverse mix, multiple hunks and missing final newline.
- **D111 · Medium.** At `core/src/file_ops.rs:1969–2000` a single-file patch generated by Git failed to match after restoring the original file. Removing only the diff and index preamble made the identical patch succeed. The same failure reproduced with worker output from `core/src/git_ops.rs:192–218`. Parse supported metadata before hunks. Round-trip both Git and worker output and fail explicitly without mutation on unsupported multi-file or binary input.

## Batch 31. Report native repository state and timestamps

### DR60 · Compare native status with Git porcelain

**Write boundary** — `core/src/git_ops.rs` including tests. Check the native tool described at `cli/src/core/capability_definitions/vcs.ts:14–15`. Use temporary repositories and compare paths, status dimensions, branch and clean flag with Git. Keep CLI review and commit tests independent.

- **D112 · High.** At `core/src/git_ops.rs:141–165` an actual merge conflict reported by Git as `UU a` yielded empty arrays, zero changes and is_clean true. Represent unresolved entries explicitly and require dirty until resolved. Cover add/add, modify/delete, ordinary conflicts, resolution and abort.
- **D113 · High.** The same classifier at `core/src/git_ops.rs:141–165` omitted both unstaged and staged type changes. Replacing a tracked file with a symbolic link returned clean before and after staging. Test both directions and ensure the correct index or working-tree category remains visible. Assert clean only after restoring both.
- **D114 · Low.** At `core/src/git_ops.rs:124–132` a repository initialized on newbranch with no commits returned “HEAD (detached)”. An actual detached checkout returned “HEAD”. Distinguish an unborn symbolic branch, attached branch and detached commit. Compare with symbolic-ref before and after the first commit and after detaching.
- **D116 · Medium.** At `core/src/git_ops.rs:141–145` a Unix filename ending in byte 0xff appeared as an empty untracked path. Return a reversible representation or an explicit unsupported-path result. Verify two distinct non-UTF-8 names remain distinguishable in staged, modified and untracked output. Preserve ordinary Unicode names.

### DR61 · Make timestamp fields machine-readable

**Write boundary** — `core/src/file_ops.rs` and `core/src/git_ops.rs` including tests after the other changes to both files.

- **D115 · Low.** At `core/src/file_ops.rs:1569,1634–1637,1649` and `core/src/git_ops.rs:82,249–256` both modified_iso and time_iso returned strings prefixed with `epoch_secs:`. Specify ISO 8601 output with explicit offset, check compatibility with consumers and round-trip known file and commit times through a strict date parser. Cover unavailable times and a non-UTC commit offset.

## Batch 32. Preserve command outcomes and output

### DR62 · Retain structured command evidence

**Write boundary** — `cli/src/core/execution_tracking.ts`, `cli/src/tools.ts`, `cli/test/execution_tracking.test.ts`, `cli/test/process_bounds_and_services.test.ts` and `cli/test/protocol.test.ts`. Pass real bridge results into the tracker and transcript summary, following `cli/src/core/run_turn.ts:595–616`. Distinguish a successful RPC from the command's outcome.

- **D117 · High.** At `cli/src/core/execution_tracking.ts:416–430,687–691` the tracker requires a numeric exit code to inspect timed_out. Running a two-second sleep with a one-second deadline yielded exit_code null and timed_out true. The transcript said timed out while the tracker recorded success. Process explicit timeout and cancellation first. Test signalled termination, null status, cancellation with a zero exit, ordinary failure, successful exit and unrelated tool output. Confirm the retry classification and progress record.
- **D118 · High.** At `cli/src/tools.ts:2051–2059,2203–2211,2280` a clamp notice precedes the JSON. Exit 23 was correctly classified as deterministic failure until a 5000-second request was capped at 1800. The tracker then recorded success and `cli/src/protocol.ts:764–796` displayed only the notice. Keep one parseable envelope with the notice visible and the exit intact. Exercise global and per-tool ceilings, transcript, `cli/src/tester.ts:793–813` parsing and evaluation receipts at `cli/src/core/tool_pipeline.ts:1103–1122`. Verify no duplicate notices.

### DR63 · Make PTY and pipe results agree

**Write boundary** — `core/src/runner.rs` including tests. Check the direct RPC path independently of the CLI's own timeout calculation.

- **D119 · Medium.** At `core/src/runner.rs:187–201` the head and tail decode separately even when the entire output fits. Printing 15,999 ASCII bytes then 雪Z produced three replacement characters in both pipe and terminal modes. Join retained bytes before decoding complete output. Test multibyte sequences across the midpoint and transport chunk boundaries, both streams, the exact cap and genuine truncation with accurate omitted-byte counts.
- **D120 · Medium.** At `core/src/runner.rs:1094–1105` a PTY collapsed exit 37 to 1. Preserve the actual status and distinguish signal or timeout where supported. Check 0, 1, 37 and 127 against the pipe runner.
- **D121 · Low.** At `core/src/runner.rs:675–699,1040–1083` the outer runner passes an already capped timeout to the terminal runner. Requesting five seconds under a three-second cap produced the notice in pipe mode and none in PTY mode. Compute the cap once, report it once and verify actual enforcement in both modes.

## Batch 33. Own background service lifetime

### DR64 · Reap children and report startup outcomes

**Write boundary** — `core/src/runner.rs` including tests and `cli/test/process_bounds_and_services.test.ts` after DR63. Use a persistent worker with finite children. Verify process state and registry independently. Preserve the live-descendant case at `core/src/runner.rs:1808–1830`.

- **D122 · High.** At `core/src/runner.rs:317–329,775–848` the background path returns after startup without retaining a waiter. After named and unnamed 400 ms sleeps finished, both direct children remained zombies and list_services still returned the named one. The bridge repeated the stale listing used at `cli/src/slash/session_commands.ts:259–271`. Require eventual reaping before worker exit, disappearance when the group finishes and no growth across repeated starts. Keep genuine running services across turn cleanup.
- **D123 · High.** At `core/src/runner.rs:783–848` startup discards the cancellation flag and converts termination without an exit code to zero. After a readiness marker, cancel acknowledged the request while the command returned exit zero and cancelled false. A self-terminating child independently returned zero. Check both RPC responses. Require explicit cancellation when acknowledged and unsuccessful status on abnormal exit. Cover normal early success, nonzero exit, and cancellation after startup.

### DR65 · Validate service requests before launch

**Write boundary** — `core/src/runner.rs`, `cli/src/tools.ts` and `cli/test/process_bounds_and_services.test.ts` after DR62 and DR64. The advertised service contract is at `cli/src/core/capability_definitions/proc.ts:35–42`. Keep direct worker and CLI behavior consistent.

- **D124 · Medium.** At `core/src/runner.rs:777–784,834–850` a request without a required service name announced an unnamed service and immediately returned an empty list on discovery. Reject missing and blank names before launch. Assert no startup marker, no registry entry and no change to normal foreground commands.
- **D125 · High.** At `core/src/runner.rs:288–305,777–821` a second launch under the same name terminated a healthy 1.6-second service before the second command exited 42. Neither service remained. Enforce unique live names before starting replacements. Test two concurrent starts, failed startup, reuse after exit and the original service's continued availability.
- **D126 · Medium.** At `core/src/runner.rs:689–699,957–965` requesting PTY plus background with a name ran a 400 ms command synchronously for 453 ms and never registered a service. Explicitly reject unsupported combinations before execution or provide the same managed startup, discovery and shutdown behavior. Test independent PTY and background requests as controls.

## Batch 34. Establish what actually ran

### DR66 · Require evidence for the selected test scope

**Write boundary** — `cli/src/tester.ts` and `cli/test/verification_binding.test.ts`. Use a two-file Node project, an operator-declared product module and the unchanged pre-turn test map. Only the product test imports that module. Instrument the test body with a marker as an independent test oracle. Verify the binding predicate and the recorded attempt at `cli/src/core/tool_pipeline.ts:1248–1275`. Require an unproven scope to remain unverified.

- **D127 · High.** At `cli/src/tester.ts:872–898,2182–2202` specifying only test/other.test.mjs on the Node command line was classified as an unfiltered suite. The binding predicate credited the unselected product test even though its marker was absent. Recognize positional paths and runner-specific targets, including Cargo integration targets and pytest files. Confirm the selected product file and actual full suite still qualify. Avoid inferring full coverage for unknown selection syntax.
- **D128 · High.** At `cli/src/tester.ts:905–930,2187–2202` a Node 24 name filter matching nothing reported a passing file wrapper. The marker remained absent yet execution and product binding both returned true. TAP showed an empty inner plan and a passing outer file. Distinguish wrapper completion from executed cases. Test spec and TAP reporters, empty files, all skipped, mixed files and a matching filter. If only a file result is available, withhold case-level claims.

### DR67 · Count real executions across reports

**Write boundary** — `cli/src/tester.ts` and `cli/test/verification_binding.test.ts` after DR66. Feed captured runner output through hasExecutedTests and the verifier decision that consumes it at `cli/src/core/completion_oracle.ts:276`.

- **D129 · High.** At `cli/src/tester.ts:966–973` concatenating two unittest runs each containing one skipped case returned true. The code sums the runs and subtracts only the first skip count. Pair summaries per run. Require false for all-skipped and true when either run executes a case. Test skipped counts alongside expected failures.
- **D130 · Medium.** At `cli/src/tester.ts:921–930` combining a skipped TAP run and a passing one returned false, while reversing the reports returned true. Evaluate all complete summaries independently and test both orders, empty suites, CRLF and an incomplete final block.
- **D131 · Medium.** At `cli/src/tester.ts:955–964` two passing pytest tests were detected in normal mode and missed under quiet output ending in “2 passed in 0.01s”. Support anchored quiet summaries with warnings, failures and skips. Reject ordinary prose and preserve the no-tests and all-skipped controls.

### DR68 · Discover and invoke the right runner

**Write boundary** — `cli/src/tester.ts` and `cli/test/tester_discovery.test.ts` after DR67. Execute the generated commands in disposable projects with no dependency downloads.

- **D132 · Medium.** At `cli/src/tester.ts:57–68,133–150` a project with pytest.ini and top-level pytest functions selected unittest discovery and ran zero tests. Honor explicit pytest configuration, including the file already recognized at `cli/src/tester.ts:591–592`. Verify a real passing and failing function, a plain unittest project and a project without tests.
- **D133 · Medium.** At `cli/src/tester.ts:120–130` the npm filter always uses -t. With a package test script of `node --test`, selecting “other” exited 9 with “bad option: -t”. Select supported runner-specific arguments or report that filtering is unavailable. Verify root and nested packages, ordinary unfiltered npm, matching and absent names and a runner that supports -t.

## Batch 35. Preserve verifier lifecycle and results

### DR69 · Own the deadline and complete process cleanup

**Write boundary** — `cli/src/tester.ts`, `cli/test/cs4_shell_audit.test.ts` and `cli/test/verifier_timeout.test.ts`. Serialize with DR66–DR68. Use short, self-terminating local commands and an isolated workspace. Record exit, elapsed time, captured output and descendant state independently.

- **D134 · High.** At `cli/src/tester.ts:694–738` normal shell exit clears the timer while descendants may still be running. A verifier returned success, then its background child created a marker 250 ms after launch. Require owned processes to finish or be cleaned up before returning on success, failure and timeout. Verify no late writes or overlap with a retry.
- **D135 · Medium.** At `cli/src/tester.ts:714–751` a command that printed its completion marker and explicitly exited 137 after 230 ms was reported timed out under a 275 ms limit. A real deadline produced the same status. Send the actual timeout decision from the supervisor independently of exit code and elapsed time. Test deterministic boundary cases with a controlled clock and preserve partial output.
- **D136 · Medium.** At `cli/src/tester.ts:30–39,700–717,739–743` 0.5 seconds became zero and a 2,147,483,648 ms timer overflowed to one millisecond, terminating a 100 ms command with exit 137 and timedOut false. Validate both configuration and direct inputs. Keep supervisor and outer timers in range including grace. Test fractions, huge values, exact bounds and defaults without long sleeps.

### DR70 · Preserve execution evidence through every adapter

**Write boundary** — `cli/src/tester.ts`, `cli/test/verifier_timeout.test.ts` and `cli/test/verification_binding.test.ts` after DR62 and DR69. Check the attempt classification at `cli/src/core/objective.ts:834–858` and the tool result at `cli/src/tools.ts:1874–1895`. D138–D140 use controlled executor responses.

- **D137 · Medium.** At `cli/src/tester.ts:770–783,839–865` a Make test taking 1.8 seconds with a one-second deadline returned an ordinary failure without timedOut or exitCode. Preserve the shell outcome through runTestSuite. Verify timeout, normal nonzero exit, success and command-not-found with partial output.
- **D138 · Medium.** At `cli/src/tester.ts:16–20,798–835` a successful transport with malformed output or a null exit and no timeout produced no executorFailed flag. Mark missing execution evidence explicitly and avoid attributing an infrastructure failure to product code. Keep an actual nonzero exit as a candidate failure and a real timeout distinct.
- **D139 · High.** At `cli/src/tester.ts:794–810,823–834` a top-level timeout was overwritten by a parsed zero exit with timed_out false. The adapter returned success. Preserve a timeout reported by either layer, disallow success and test conflicting signals in both directions.
- **D140 · High.** At `cli/src/tester.ts:802–810` an envelope with cancelled true and exit zero passed verification. Carry cancellation through the verifier result, withhold passing evidence and keep cancellation distinct from timeout. Test output produced before cancellation, normal success and an interrupted run without an exit code.

## Batch 36. Keep verification records consistent

### DR71 · Retain timed-out attempt status

**Write boundary** — `cli/src/core/tool_pipeline.ts` and `cli/test/vc7_run_tests_convergence.test.ts` after DR70. Exercise afterToolCall with a real objective ledger and controlled run_tests receipts.

- **D141 · Medium.** At `cli/src/core/tool_pipeline.ts:1172,1267–1277` a single timeout produced a timed_out validation check but a FAILED objective attempt. Successful and all-skipped controls agreed across both records. Store TIMED_OUT for an expired attempt and retain its deadline and partial output. Compare with `cli/src/core/spine_handlers.ts:446–457`. Verify an ordinary failure stays FAILED and timeout history is distinguishable on resume.

### DR72 · Keep mandatory checks in the reusable verdict

**Write boundary** — `cli/src/core/spine_handlers.ts`, `cli/src/agent.ts`, `cli/test/vc6_typecheck_gaps.test.ts` and `cli/test/objective_continuation.test.ts` after DR71. Use a local scripted gateway, a real TypeScript compiler and an npm script running Node tests against a declared TypeScript module.

- **D142 · High.** At `cli/src/core/spine_handlers.ts:416–456,481,542` a runtime test passed for a numeric export annotated as string. The mandatory compiler check failed, completion was refused and validation recorded failure, yet the newest general attempt was PASSED with deliverable binding true. `cli/src/agent.ts:3167–3179` returned it as the current pass consumed at `cli/src/core/spine_handlers.ts:1148`. With a number annotation the same test and compiler both passed. Keep component results visible and exclude any run with an outstanding mandatory failure from reusable passing evidence. Test requirement updates against the same candidate before and after correction, including state reload and an optional check. The probe established inconsistent records. The final turn remained blocked.

## Batch 37. Respect startup and restart boundaries

### DR73 · Bind queued input to a deliberate action

**Write boundary** — `core/src/bin/nexus_tui/live_state.rs`, `core/src/bin/nexus_tui/live.rs` and `cli/test/tui_multiline_e2e.test.ts`. Test both state transitions and an actual pseudo-terminal with a fixture sidecar waiting for a readiness signal. Capture every protocol write.

- **D143 · High.** At `core/src/bin/nexus_tui/live_state.rs:1215–1220,2855–2862,2897,2924–2929` a queued Enter is a flag against a mutable draft. Submit x while connecting, clear it with Ctrl+L, then type “unsent” without Enter. The live terminal sent “unsent” when the fixture became ready. Ctrl+C and deleting the last character reproduced in the state machine. Cancel the queued action when its draft is cleared or edited, show whether a send remains queued and assert zero unconfirmed sends. An unchanged queued draft must send once.
- **D144 · Medium.** At `core/src/bin/nexus_tui/live.rs:266–268,320–325,763–777,900–906` the event pump ignores the exit result of a queued Quit. Entering /quit during startup shut down the fixture but left the terminal process running after 1.25 seconds. The ready control exited zero. Propagate quit through the event loop and require one shutdown, restored terminal modes and bounded exit in both orders.

### DR74 · Track a new sidecar independently of display fields

**Write boundary** — `core/src/bin/nexus_tui/live.rs`, `core/src/bin/nexus_tui/live_state.rs` and their tests after DR73. Check the first launch, a failed launch and a subsequent restart.

- **D145 · Medium.** At `cli/src/sidecar.ts:1609–1612` a filesystem root has an empty basename. A valid session.state with workspace / and empty workspace_name left `core/src/bin/nexus_tui/live_state.rs:1153–1158,1310–1347` connecting and Enter permanently queued. Use receipt of session state as the readiness criterion. Test an empty label, a normal label and a missing state event independently.
- **D146 · High.** At `core/src/bin/nexus_tui/live_state.rs:1153–1158,1215–1220,1267–1277,2022–2064` restart retained the old workspace label and pending prompt. The next hello alone released a queued message before the replacement session reported its state. Reset prior request and readiness state while retaining editable text. Require no outbound prompt after hello alone and handle both busy and idle first states safely.
- **D147 · Medium.** At `core/src/bin/nexus_tui/live.rs:88–104,121–132` launch searches the entire argument vector for --check. Supplying it after the passthrough delimiter exited zero without starting the fixture sidecar. Interpret launch options only before the delimiter. Test standalone check mode, forwarded flags, ordinary values and invalid launcher options.

## Batch 38. Preserve terminal draft content

### DR75 · Maintain cursor and layout invariants

**Write boundary** — `core/src/bin/nexus_tui/composer.rs` and `core/src/bin/nexus_tui/live_view.rs` including tests. Assert cursor positions in both UTF-8 bytes and rendered cells after every operation.

- **D148 · Medium.** At `core/src/bin/nexus_tui/composer.rs:231–256,359–401,419–439` inserting a zero-width joiner between the woman and laptop emoji after an initial a left the cursor at byte 8 inside the joined grapheme. Layout placed it at column zero and Backspace left the laptop. Restore a grapheme boundary after edits that join adjacent clusters. Check insertion, deletion, expansion and both arrow directions with combining marks and emoji.
- **D149 · Low.** At `core/src/bin/nexus_tui/composer.rs:359–405` a width of five leaves three cells for text. In `abc\nxyz`, End on the first line rendered three rows including a blank middle row. Right removed that row without changing text or visual cursor coordinates. Keep explicit newline layout stable as the cursor crosses the boundary. Retain the trailing cursor row at true end of input and test wide characters.

### DR76 · Preserve the distinction between pasted data and commands

**Write boundary** — `core/src/bin/nexus_tui/composer.rs`, `core/src/bin/nexus_tui/live_state.rs`, `core/src/bin/nexus_tui/slash.rs` and `cli/test/tui_multiline_e2e.test.ts` after DR74 and DR75.

- **D150 · Medium.** At `core/src/bin/nexus_tui/composer.rs:56–61,132–151,164–196,231–237` a paste beginning with literal U+F0001 followed by a newline and abc acquired an extra newline and abc after expand and submit. The literal collided with a retained buffer identifier. Ordinary insertion also discards these code points. Track placeholders separately from text or encode them reversibly. Test literal private-use characters, mixed buffers, expansion, history and deletion.
- **D151 · High.** At `core/src/bin/nexus_tui/live_state.rs:2930–2949` the slash parser sees the placeholder before expansion. Typing /exit and a space then pasting two lines returned Quit and discarded the draft. Pasting the whole multiline input submitted a prompt. Enforce the multiline contract at `core/src/bin/nexus_tui/slash.rs:24–61,124–146` across segmented input. Keep text-body commands usable and verify one ordinary prompt with no local quit or slash dispatch for multiline objectives.

## Batch 39. Restore returned messages exactly once

### DR77 · Correlate refusal and steering events

**Write boundary** — `core/src/bin/nexus_tui/live_state.rs`, `cli/test/sidecar_steering_diff.test.ts` and `cli/test/tui_multiline_e2e.test.ts` after DR76. Keep the sidecar event limits and sanitization intact. Exercise actual serialized events and controlled duplicate or out-of-order delivery.

- **D152 · High.** At `cli/src/sidecar.ts:550–551,1701,1731–1740` a 65,003-character steering message produced a 64,023-character cancelled echo ending in a truncation marker. `core/src/bin/nexus_tui/live_state.rs:1432–1459,3024–3037` preferred that echo over the locally retained original. Restore the local draft for a matching ID. Check exact suffix and full length above and below the limit while keeping transcript output bounded.
- **D153 · Medium.** At `core/src/bin/nexus_tui/live_state.rs:1432–1459` repeating the cancelled acknowledgement appended another copy and grew the restored draft to 128,047 characters. Apply terminal acknowledgements once and ignore stale transitions after completion. Check duplicate cancellation, cancellation after application and two distinct returned messages in order.
- **D154 · Medium.** At `core/src/bin/nexus_tui/live_state.rs:1726–1748` a NO_PROVIDER error for another ID consumed the saved draft before comparing IDs. A subsequent refusal for the actual turn restored nothing. Inspect identity before taking the saved prompt. Verify unrelated errors, matching refusal, retained paste buffers and preservation of newly typed text.

## Batch 40. Keep inspector input in focus

### DR78 · Route queued keys like individual keys

**Write boundary** — `core/src/bin/nexus_tui/live.rs`, `core/src/bin/nexus_tui/live_view.rs` and `cli/test/tui_surface_e2e.test.ts` after DR74. Drive a real terminal with deterministic grouped and separated writes. Preserve existing approval and multiline input behavior.

- **D155 · High.** At `core/src/bin/nexus_tui/live.rs:829–873` queued keys bypass presentation handling. In a 110-column terminal, type draft, focus the inspector with Ctrl+B, then deliver j and Enter together. The sidecar received a prompt containing draftj. Separate writes sent nothing. Even an empty composer submitted jj when both movement keys and Enter arrived together. Route ordinary queued keys through the same focus logic and require identical panel actions and zero prompt writes.

### DR79 · Release hidden focus and preserve cancellation

**Write boundary** — `core/src/bin/nexus_tui/live_view.rs`, `core/src/bin/nexus_tui/inspector.rs` and `cli/test/tui_surface_e2e.test.ts` after DR78.

- **D156 · Medium.** At `core/src/bin/nexus_tui/live_view.rs:93–137,495–505,2921–2927` and `core/src/bin/nexus_tui/inspector.rs:13–14,43–50` resizing from 140 to 85 columns hid the automatically shown inspector while it kept focus and consumed x. Reconcile focus when visibility changes. Test both directions, explicit visibility overrides and restoration of the previous pane.
- **D157 · High.** At `core/src/bin/nexus_tui/live_view.rs:112–137` unrecognized inspector keys are consumed, including Ctrl+C. In a busy live terminal Ctrl+C sent cancel from the composer and sent no command with inspector focus. The controlled idle state retained its draft. Preserve the global interrupt behavior defined at `core/src/bin/nexus_tui/live_state.rs:2652–2655,2790–2863`. Test busy cancellation, clearing an idle draft and quitting with an empty draft, each exactly once.

## Batch 41. Show current review evidence

### DR80 · Navigate the session change that the inspector advertises

**Write boundary** — `core/src/bin/nexus_tui/live_view.rs`, `core/src/bin/nexus_tui/live_state.rs` and `cli/test/tui_diff_e2e.test.ts` after DR77 and DR79. Follow the session ledger contract in `docs/v1.4.1/PLAN.md:113`.

- **D158 · Medium.** At `core/src/bin/nexus_tui/live_view.rs:122–137,210–222,246–253,2921–2926` a file listed only in the session snapshot showed Enter for diff. Enter consumed the key without opening a panel, sending a request or changing the frame. Open the corresponding session review or explicitly report why it is unavailable. Cover restored sessions and changes without transcript cards.
- **D159 · Medium.** The first-match lookup at `core/src/bin/nexus_tui/live_view.rs:246–253` requested the first edit's evidence e1 after two edits to one file with a net session row. Show the selected session delta and distinguish any single-operation fallback. Check two edits, intervening unrelated edits and a file restored to baseline.

### DR81 · Retire prior presentation state on restart

**Write boundary** — `core/src/bin/nexus_tui/live.rs` and `core/src/bin/nexus_tui/live_view.rs` including tests after DR80.

- **D160 · High.** At `core/src/bin/nexus_tui/live.rs:245–262,326–332` restart resets the session without resetting presentation. After a simulated crash and fresh idle state the rendered inspector still showed VERIFIED, receipt-x and the old token counts from `core/src/bin/nexus_tui/live_view.rs:45–80,531–553`. Clear session-specific presentation on restart, including focused selection. Retain previous transcript entries as history. Test idle reconnect, failed reconnect and the first new result with independent receipt and usage.

## Batch 42. Preserve dashboard activity and launch paths

### DR82 · Specify the dashboard timeline

**Write boundary** — `cli/src/tui.ts`, `cli/test/app.test.ts`. Feed the same messages to the plain renderer and the interactive snapshot serializer. Assert order, labels and absence of private reasoning before changing projection.

- **D161 · High.** At `cli/src/tui.ts:140–145` the dashboard marked a refused write_file as a change titled “Writing file complete”. The message from `cli/src/core/agent_support.ts:314–317,334–337` explicitly states no action occurred. Full replay at `cli/src/sidecar.ts:1523–1525` correctly marked it failed. Exercise interrupted batches from `cli/src/core/run_turn.ts:1239–1249`, recovery refusals and a successful write. Only the successful write may produce a completed change.
- **D162 · Medium.** At `cli/src/tui.ts:131–148` a reply containing “Here is a step” and one write_file call yielded just the call. Full replay retained both. Emit visible prose once before its calls. Test two calls, thought-only content, text-only replies and the recent activity limit.
- **D163 · Low.** At `cli/src/tui.ts:41–56,162–163` a width of 41 and an objective of 25 ASCII letters followed by an emoji and more text produced a lone high surrogate before the ellipsis. The resulting string failed isWellFormed(). Clip at grapheme boundaries within the available display cells. Check combining marks, wide text, emoji and an exact ASCII fit.

### DR83 · Launch the viewer that Cargo built

**Write boundary** — `cli/src/{tui,index}.ts`, `cli/test/app.test.ts`. Follow DR82. Use temporary source and packaged trees. Capture the exact executable and count launches.

- **D164 · Medium.** The REPL command at `cli/src/repl.ts:1835–1838` invokes `cli/src/tui.ts:66–76`. Its build inherits CARGO_TARGET_DIR but the existence check always looks under core/target in source mode. A stand-in Cargo wrote a working viewer in the requested isolated release directory and exited zero. The launcher reported “Unable to build” with exit zero. The direct viewer control worked. Resolve the actual build output consistently with source discovery at `cli/src/index.ts:189–201`. Test a fresh build, reuse, a stale default binary, explicit override, a failed build and missing packaged files.

## Batch 43. Keep snapshot evidence reachable

### DR84 · Bound scrolling by the rendered content

**Write boundary** — `core/src/bin/nexus_tui.rs` and its inline tests. Specify the visible range and active milestone for each layout. Drive keys and resize events in the test backend and repeat on the built snapshot viewer.

- **D165 · Low.** At `core/src/bin/nexus_tui.rs:454–468,542–564` compact mode showed the first active milestone of eight at 58×14. The last-five window omitted it at 96×24 and 120×40. Keep the active item visible when there is room for only part of the plan. Test first, middle, last and no active item.
- **D166 · Low.** At `core/src/bin/nexus_tui.rs:185–201,623–656` a two-line detail at 80×24 fitted without scrolling. Offset two hid both lines while the evidence title remained. Clamp to the last full viewport using actual wrapped rows. Check Down on a short detail, repeated scrolling, switching items and enlarging the window.
- **D167 · Medium.** At `core/src/bin/nexus_tui.rs:98–104,191–197,623–657` the scroll offset saturates at 65,535. With 65,556 input lines at 100×30 the maximum offset still displayed 16 ordinary rows and never reached the final marker. Use a full-size row index and render a bounded window. Verify the first and last markers around the 16-bit boundary, including narrower widths that wrap lines.

## Batch 44. Bind both ends of a task merge

### DR85 · Persist and recheck the intended source and destination

**Write boundary** — `cli/src/{agent,worktree,session,core/state,core/state_schema}.ts`, `cli/test/{collaboration_concurrency,worktree_checkpoint_lifecycle,recover_worktree_conversation,candidate}.test.ts`. Specify creation, recovery, forks and older records without destination metadata. Test the agent entry point as well as direct manager calls. Compare both refs, commits and files at every exit. Use the contract in `docs/v1.3.2/COLLABORATION_CONCURRENCY_SPEC.md:104–106`.

- **D168 · High.** Creation returns baseHead at `cli/src/worktree.ts:160–177`. The agent drops it at `cli/src/agent.ts:5445–5448,1050–1059,1143–1152` and passes no expectedDestinationHead at `cli/src/agent.ts:1353–1359`. After an unrelated destination commit the agent accepted and removed a verified task. The manager with the saved SHA returned DESTINATION_MOVED. Require the recorded base through resume and an explicit decision for movement. Test an unchanged destination and a fork whose starting commit differs from its destination.
- **D169 · High.** At `cli/src/worktree.ts:507–513,529–548,556–561` the destination comparison uses only a SHA. Switching main to a new branch at that same commit sent the merge to the new branch. Preserve destination ref identity as well as the commit. Test same-SHA branch switches, detached destinations and linked originating checkouts.
- **D170 · High.** At `cli/src/worktree.ts:418–443,513–525,550–592` preparation commits on the current task checkout while counting and merging the original branch. After switching the task to another branch or detaching it, both calls reported one commit merged and removed the checkout. The destination lacked the file in both cases. Require the recorded task branch and validated commit before mutation and prove inclusion before cleanup. Preserve both branches and the checkout on mismatch.

## Batch 45. Preserve existing Git state

### DR86 · Protect destination files and operations

**Write boundary** — `cli/src/worktree.ts`, `cli/test/{candidate,collaboration_concurrency}.test.ts`. After DR85, snapshot destination contents, index, HEAD, operation metadata and status before each test.

- **D171 · High.** The clean-root check at `cli/src/worktree.ts:392–397` misses ignored files. At `cli/src/worktree.ts:556–561` a task that tracked an excluded path replaced the destination's local bytes “local” with “verified”. Refuse an ignored collision without changing either copy. Include nested files, directory collisions and unrelated ignored build output.
- **D172 · High.** With an existing no-commit merge of an empty commit, status was clean and MERGE_HEAD existed. The task merge failed, then `cli/src/worktree.ts:561–581` aborted the operator's merge and reported the checkout untouched. Refuse an operation already in progress. Abort only an operation started by this attempt, check the abort result and distinguish actual conflicts from other failures. Test prior merge metadata, a fresh conflict and failed recovery.

### DR87 · Preserve task staging on refusal

**Write boundary** — `cli/src/worktree.ts`, `cli/test/{candidate,collaboration_concurrency}.test.ts`. Compare the source HEAD, index blob IDs and worktree bytes independently.

- **D173 · High.** At `cli/src/worktree.ts:513–548` add -A and commit precede the destination check. With separate staged and unstaged edits, DESTINATION_MOVED left a new commit and a clean index. With a staged edit and working bytes restored to HEAD, add erased the index-only edit and commit failed. Check movement before writing. Prepare without destroying staged content, including on commit failure. Assert the exact original index on both refusals and correct merged content on success.

## Batch 46. Limit task cleanup to owned state

### DR88 · Respect Git removal decisions and report partial completion

**Write boundary** — `cli/src/{worktree,agent}.ts`, `cli/test/{worktree_checkpoint_lifecycle,candidate,worktrunk_review}.test.ts`. Record the checkout, branch, registration and durable binding separately. Specify retry after a merge that succeeded before cleanup failed.

- **D174 · High.** At `cli/src/worktree.ts:618–649` a Git refusal triggers recursive deletion. Discard of a locked worktree returned success, removed its unsaved file and directory, and left the locked registration and branch. Preserve the checkout and propagate refusal to `cli/src/agent.ts:1403–1416`. Test a locked dirty checkout, ordinary removal and branch deletion failure.
- **D175 · High.** At `cli/src/worktree.ts:628–629,643–648` discard prunes the entire repository. Temporarily moving an unrelated linked checkout offline and discarding a different task removed the offline checkout's registration. Limit cleanup to the identified task. Move the sibling back and verify Git can still read its branch, index and local edits.
- **D176 · Medium.** At `cli/src/worktree.ts:586–595` merge ignores the discard result. A controlled cleanup failure after a real merge left the checkout present while the caller received unqualified success. At `cli/src/agent.ts:1360–1374` success clears the binding. Report the completed merge and remaining cleanup separately. Test restart and retry without a second merge or an inaccessible orphan.

### DR89 · Distinguish missing, detached and unrelated checkouts

**Write boundary** — `cli/src/{worktree,agent}.ts`, `cli/test/{worktree_checkpoint_lifecycle,worktrunk_review}.test.ts`. Exercise inventory and the automatic post-turn decision together.

- **D177 · High.** At `cli/src/worktree.ts:281–291,342–358` a missing task returned clean. A clean detached checkout with a new committed file also returned clean because the comparison used the old branch. Following the discard path at `cli/src/agent.ts:5497–5520` removed the detached checkout, leaving its commit on no branch or listed worktree. Require positive evidence of the original binding and no changes before automatic discard. Test detached, renamed, unavailable, dirty and genuinely clean tasks.
- **D178 · Medium.** At `cli/src/worktree.ts:237–273` the string prefix admitted an independent checkout under worktrees-other/extra and supplied the old branch name for a detached task. The CLI displays that inventory at `cli/src/index.ts:1480–1490`. Require direct task directories and preserve actual branch, detached and locked states. Cover adjacent prefixes, nested paths and ordinary task entries.

## Batch 47. Preserve fork contents and history boundaries

### DR90 · Copy the workspace snapshot faithfully

**Write boundary** — `cli/src/{worktree,worktrunk/git}.ts`, `cli/test/{session_fork,session_fork_start_run,worktrunk_review}.test.ts`. Follow `docs/USER_MANUAL.md:726` and `docs/v1.2.1/PLAN.md:144`. Compare bytes, staged entries and status independently on both sides. Verify source immutability and removal of any incomplete fork.

- **D179 · High.** At `cli/src/worktree.ts:205–221` tracked patches use the UTF-8 string transport at `cli/src/worktrunk/git.ts:174–183`. For staged and unstaged files the source hex 42ff0a became 42efbfbd0a in successful forks. Ordinary UTF-8 and a NUL-containing binary patch survived. Use byte-preserving patch input and output with byte limits. Cover added and modified files and overlapping edits.
- **D180 · Medium.** At `cli/src/worktree.ts:690–694,712–714` an untracked symlink target with bytes 61fe62 became 61efbfbd62. Measure and recreate link targets as bytes where supported. Verify readlink equality for ordinary, dangling and non-UTF-8 targets or refuse before saving a lossy fork.
- **D181 · Medium.** At `cli/src/worktree.ts:207–221` a file registered with git add -N became an untracked file in the fork. Its content survived but the ordinary unstaged diff lost the addition. Preserve intent-to-add metadata or report that the snapshot cannot be represented. Check porcelain status, cached and uncached diffs, and a truly untracked control.

### DR91 · Validate retained exchanges and summaries

**Write boundary** — `cli/src/session.ts`, `cli/test/{session_fork,session_fork_start}.test.ts`. Reload every saved fork and run the resume audit. Check the source digest and absence of partial destination records after refusal.

- **D182 · Medium.** At `cli/src/session.ts:92–105,393–397` a cut immediately after a first-message assistant call kept the unanswered call. A later user message also hid an incomplete earlier exchange. Validate the entire selected prefix, back up to a complete boundary and refuse if none exists. Check parallel calls, a normal user-first cut and a fully answered first exchange.
- **D183 · Medium.** At `cli/src/session.ts:403–423,448` a missing or malformed archive record automatically qualifies its compaction for retention. Cutting before the only summary left one committed compaction with zero originals in both cases. The intact archive control kept zero compactions. Require evidence that the summary belongs to the prefix or explicitly refuse an ambiguous cut. Verify the retained IDs, counts and missing-compaction diagnostics after reload, including legacy whole-session forks.

## Batch 48. Require evidence before removing a named worktree

### DR92 · Prove integration against the current target

**Write boundary** — `cli/src/worktrunk/{core,merge}.ts`, `cli/test/worktrunk_{review,merge}.test.ts`, `docs/WORKTREES.md`. Specify which comparisons can authorize deletion under `docs/WORKTREES.md:101–104,163–168`. Test list, preview, prune and remove against the same branch histories. Compare refs, trees and registrations after each command.

- **D184 · High.** At `cli/src/worktrunk/core.ts:183–199` git cherry treated two Python additions as equivalent. In one, a second print was inside a conditional. In the other it ran unconditionally. Prune reported patch-id integration and deleted the only topic branch and checkout. The manual currently permits patch-id equivalence. Require stronger evidence before automatic deletion and amend that policy. Include whitespace inside a string, equivalent commits with different metadata, same-tree and unmerged controls.
- **D185 · High.** At `cli/src/worktrunk/core.ts:447–472,490–496,561–568` integration uses the target captured before the removal lock. Moving main back one commit in beforeLock left topic alone at the original tip. Prune still removed topic and its branch. Recheck the target ref under the lock and preserve the last reference if the target moves before deletion. Exercise both remove and prune with advancing, rewinding and stable targets.

### DR93 · Keep live work and task registrations

**Write boundary** — `cli/src/worktrunk/{core,merge}.ts`, `cli/test/worktrunk_{review,merge}.test.ts`. Follow DR92. Specify protected state for every removal mode and assert that dry runs make no changes.

- **D186 · High.** At `cli/src/worktrunk/core.ts:478–487,534–540` the ignored-file check precedes final removal. An ignored file created in beforeRemove was deleted by ordinary remove. The same happened in beforeGitRemove during prune without --discard-ignored. Git refused late tracked and ordinary untracked edits. Preserve late ignored output, test both interleavings and retain deliberate discard behavior.
- **D187 · Medium.** At `cli/src/worktrunk/merge.ts:403–426` the stale path runs before task classification. Prune kept a live speculative task, then cleared an equivalent registration when the directory was temporarily offline. Its branch survived. Apply the task exclusion in `docs/WORKTREES.md:101–104` before stale cleanup and verify the original checkout can be brought back. Include ordinary stale branches and locked entries.
- **D188 · Medium.** At `cli/src/worktrunk/core.ts:478–487` and `cli/src/worktrunk/merge.ts:427–445` a clean status can conceal an unfinished operation. A no-commit merge of an empty side commit left MERGE_HEAD present. Both remove and prune deleted the checkout and its pending operation. Keep active operations on ordinary cleanup. Cover an empty pending merge, a stopped rebase, clean idle state and the corresponding preview.

## Batch 49. Preserve named merge inputs

### DR94 · Keep source edits through backup and rebase

**Write boundary** — `cli/src/worktrunk/{merge,verification}.ts`, `cli/test/worktrunk_{merge,receipt}.test.ts`, `docs/WORKTREES.md`. Follow DR93. Define the recoverable source and expected target tree. Check the working file, cached blob, backup ref and final tree independently. Repeat with a recorded verification and the documented explicit waiver.

- **D189 · High.** At `cli/src/worktrunk/merge.ts:282–300,303–321,360–373` the rebase dropped the indentation-distinct Python commit from D184. Default merge and --no-squash reported success and deleted the branch and checkout while main remained at the original target SHA. The backup still held the different source bytes. With --no-rebase the operation refused and kept the checkout. Detect skipped non-equivalent changes before cleanup. Require a conflict or an explicit decision where the edits disagree.
- **D190 · High.** At `cli/src/worktrunk/merge.ts:106–114,232–251` the backup captures the working tree and add -A replaces the original index. With index-only content and working bytes restored to HEAD, both main and backup contained the base bytes after successful removal. With different working content both contained that newer version. Preserve the staged version independently or refuse a destructive merge. Check a staged-only addition, a partial edit and identical index and working bytes.

### DR95 · Recheck both checkouts before preparing the merge

**Write boundary** — `cli/src/worktrunk/merge.ts`, `cli/test/worktrunk_{merge,receipt}.test.ts`. Follow DR94. Assert that every refusal before preparation leaves the source index, both refs and operation state untouched.

- **D191 · High.** At `cli/src/worktrunk/merge.ts:227–251,303–321` switching the dirty source from topic to a new branch at preMerge caused the command to commit on the new branch, fast-forward from the original topic and report success. Main lacked the new file. The checkout survived only because removal refused. Check the source symbolic ref and commit again before mutation and confirm the intended result before reporting success. Include a same-SHA switch and a detached source.
- **D192 · Medium.** At `cli/src/worktrunk/merge.ts:164–168,237–251,312–318` only the source gets an operation check. With a clean pending merge in the target, Nexus committed the dirty source before Git refused the fast-forward. The error blamed movement despite an unchanged target. Refuse busy targets before making a backup or committing. Verify prior MERGE_HEAD survives, staged contents stay unchanged and actual target movement retains its own diagnosis.

## Batch 50. Reopen and populate the right checkout

### DR96 · Retire obsolete branch and checkout state

**Write boundary** — `cli/src/worktrunk/core.ts`, `cli/test/worktrunk_{core,review}.test.ts`. Follow DR93. Check branch configuration and repository inventory before removal and again on recreation.

- **D193 · Medium.** At `cli/src/worktrunk/core.ts:561–571,594–598` compare-and-delete removes the ref while its branch configuration persists. After removing topic and recreating it with switch -c, the new branch inherited the former upstream main and description “obsolete”. Retire only the deleted branch's configuration while preserving concurrent replacements. Verify settings on retained branches and on a branch created with the same name.
- **D194 · Medium.** At `cli/src/worktrunk/core.ts:212–221,285–291` switch returned success and created=false for a missing directory still listed by Git. Confirm a usable checkout before updating the previous branch or returning its path. Test a stale registration, an offline locked checkout, a restored checkout and a live switch.

### DR97 · Preserve distinct names when copying ignored files

**Write boundary** — `cli/src/worktrunk/{copy,git}.ts`, `cli/test/worktrunk_copy.test.ts`. Coordinate byte transport with DR90. Require preview and execution to agree on each source name and destination under `docs/WORKTREES.md:60–72`.

- **D195 · Medium.** On Linux at `cli/src/worktrunk/copy.ts:96–119,214–220,317–337` and `cli/src/worktrunk/git.ts:174–183` a filename consisting of byte ff caused an ENOENT for a different name. When both ff and literal U+FFFD existed alongside an ordinary file, preview promised three files. Execution succeeded with only two and omitted ff. Carry names as bytes or refuse unrepresentable names before planning. Check include patterns, --all-ignored, a literal U+FFFD by itself and an ordinary UTF-8 copy.

## Batch 51. Restore and retain the selected session

### DR98 · Use the bound checkout throughout the session

**Write boundary** — `cli/src/{agent,repl,sidecar,session}.ts`, `cli/test/{session_fork_start,recover_worktree_conversation,session_durable_fields}.test.ts`. After DR85 and DR91, specify restoration for named sources and their independent task forks under `docs/USER_MANUAL.md:726`. Check the agent's live workspace, application config, session identity and saved binding separately.

- **D196 · High.** At `cli/src/index.ts:315–328`, `cli/src/repl.ts:177–188,1365–1376,1389–1396` and `cli/src/sidecar.ts:1389–1408` interactive resume uses the recorded primary workspace. A real fork contained “fork marker” while both restored agents read “base” in the primary checkout and had no active binding. Direct resume of the named source did the same. Validate and enter the bound checkout before restoring messages. Test unavailable bindings and unbound sessions and assert that edits affect only the selected checkout.
- **D197 · High.** The next interactive save at `cli/src/repl.ts:317–344` and `cli/src/sidecar.ts:1341–1381` omits the binding. The replacement at `cli/src/session.ts:183–188` stored null on both surfaces. Preserve the primary identity and validated live binding until an explicit transition clears it. Reload twice and fork again to verify independence.

### DR99 · Preserve session metadata on progress writes

**Write boundary** — `cli/src/{session,repl,sidecar}.ts`, `cli/test/{session_durable_fields,retention_state_v2,session_fork_start}.test.ts`. Follow DR98. Compare each persisted envelope with its predecessor and verify the retention plan without executing cleanup.

- **D198 · High.** A saved pinned session lost its pin after either interactive writer replaced it at `cli/src/repl.ts:322–344` or `cli/src/sidecar.ts:1354–1381`. At `cli/src/session.ts:201,216–226` omission clears the stored field and indexes false. The same zero-byte retention plan left it protected before save and selected it afterward, contrary to `cli/src/core/state.ts:184–185`. Keep the pin on omission. Test explicit unpin and never-pinned controls.
- **D199 · Medium.** Both writers replace createdAt with the save time and omit the forkedFrom set at `cli/src/session.ts:453`. After one save a 2025 creation date became the current date and the source ID and cut disappeared. Preserve creation time and lineage while advancing updatedAt. Test full, truncated and ordinary sessions.
- **D200 · Medium.** At `cli/src/repl.ts:177–188,317–344` a restored one-phase active plan became an empty list in memory and on disk. The sidecar control at `cli/src/sidecar.ts:1410–1415` retained it. Restore the selected plan, clear any prior session plan on an empty record and verify startup and in-session resume.

### DR100 · Preserve unfinished operation records

**Write boundary** — `cli/src/{agent,session,repl,sidecar,core/state}.ts`, `cli/test/{session_durable_fields,state}.test.ts`. Follow DR99. Use stored operation records without invoking the tool.

- **D201 · High.** A session with an in-flight read_file written by `cli/src/core/state.ts:833–856` resumed on both interactive paths. After one save currentOperation was null. The conversation path at `cli/src/agent.ts:2796–2838` and writers at `cli/src/repl.ts:322–344` and `cli/src/sidecar.ts:1354–1381` omit the unresolved call. Distinguish the operation ledger from the pending invocation. Preserve its ID, sequence and interruption outcome until reconciliation. Cover a missing result, an already reconciled call and repeated save and resume.

## Batch 52. Select current validation evidence on recovery

### DR101 · Replace task-specific evidence atomically

**Write boundary** — `cli/src/{agent,core/app,core/state}.ts`, `cli/test/{state,candidate,recover_worktree_conversation}.test.ts`. Follow DR100. Specify active receipt selection separately from retained historical results. Check the agent, the application getter and a fresh reload after checkpoint.

- **D202 · High.** At `cli/src/agent.ts:1217–1221` the field is assigned only for a nonempty receipt list. Recovering task A with a passing receipt and then B with an empty list left A's receipt active. A checkpoint at `cli/src/agent.ts:1060–1062` wrote it into B. Clear task-specific evidence before loading a new task, even at an identical workspace revision. Include a fresh-agent control.
- **D203 · High.** At `cli/src/core/state.ts:1014–1037,1124–1155` two recorded candidates retained two passing receipts. The current disk candidate matched the second. At `cli/src/agent.ts:1217–1221` the first pass won, the application returned it and the next checkpoint replaced the current ID with the older one. Select only applicable evidence and retain historical results separately. Reverse insertion order and test an invalidated latest result.
- **D204 · Medium.** A controlled candidate computation failure at `cli/src/core/state.ts:1157–1160` yielded missing_workspace but the agent still exposed a passing receipt. Require successful reconciliation for current evidence, including the fallback at `cli/src/core/app.ts:175–188`. Test unavailable, restored and changed workspaces. The observation concerns active reporting and does not establish that a merge occurred.

## Batch 53. Resolve sessions from the live store

### DR102 · Resolve the selected workspace and physical record

**Write boundary** — `cli/src/session.ts`, `cli/test/{session_state_v2,state_migration}.test.ts`. Include `cli/src/audit_export.ts` and `cli/test/audit_export.test.ts` for D206. Follow DR100. Apply `docs/STATE_COMPATIBILITY.md:78–90` with and without a cache. A unique physical record has one vote even when it has aliases.

- **D205 · Medium.** At `cli/src/session.ts:554–558,738–773` latest chooses the first entry globally before checking its workspace. With an older session in A and newer one in B, a manager bound to A returned null for latest although explicit load of A succeeded. Select the most recent eligible session, respecting linked checkouts. Test an empty workspace and a newer damaged local record whose error must surface.
- **D206 · Medium.** At `cli/src/session.ts:216–226,239–289,302–315` saving session conversation under task work-123 listed conversation, but neither the full session ID nor conv loaded it. The physical key worked. With second and second-store a single record made seco ambiguous. Map aliases to the physical key and count distinct live records. Test a rebuilt cache and two genuinely matching records. Audit export independently rejected the exact listed session ID and accepted the task key at `cli/src/audit_export.ts:284–292,609–620`. Exercise the same alias mapping with an explicit sessions store, retaining exact-only selection and rejecting ambiguous matches.
- **D207 · Medium.** After deleting task-abcxyz through `cli/src/core/state.ts:568–605`, task-abc still matched both that missing record and task-abcdef. Listing sessions once made the same prefix work. At `cli/src/session.ts:265–289` require a live envelope before accepting an index candidate. Test deletion and quarantine without an intervening list.

### DR103 · Rebuild damaged and stale listing caches

**Write boundary** — `cli/src/session.ts`, `cli/test/{session_state_v2,state_migration}.test.ts`. Follow DR102. Compare list, latest and direct reload with a fresh rebuild as the control.

- **D208 · Medium.** At `cli/src/session.ts:667–694,729–736` a version-one cache with sessions set to null passed the object test and listing threw TypeError. A cached entry with a future mtime and no ID made latest throw during lookup. Validate the map and individual entries before reuse. Rebuild malformed caches without modifying good session records.
- **D209 · Medium.** At `cli/src/session.ts:699–722` a restored envelope with an older mtime and different title loaded with the new title while list returned the previous one. A newly malformed envelope also stayed listed under cached metadata after parsing failed. Detect replacements in either time direction, reconcile failed reads explicitly and test changed message counts and pins.

## Batch 54. Separate records from metadata and surface read failures

### DR104 · Keep logical IDs and storage files unambiguous

**Write boundary** — `cli/src/{session,core/state}.ts`, `cli/test/{session_state_v2,task_state_v2,state_migration}.test.ts`. Follow DR101 and DR103. Specify the supported ID namespace and migration behavior. Test all reserved names before any file is created or overwritten.

- **D210 · High.** At `cli/src/session.ts:216–226,564–596` and `cli/src/core/state.ts:422–430` saving index in a fresh store succeeded, then the cache replaced its primary envelope. Its journal remained and the session could no longer be loaded. Conversely, exact lookup on an unbound manager migrated a plain index cache into a legacy session. Reserve metadata names on write and lookup. Verify the cache and existing records remain unchanged on refusal.
- **D211 · Medium.** At `cli/src/session.ts:108–116,239–246,302–315` a saved id.json was listed but neither id.json nor id could resume it. The state manager could read it directly. A session named run.review-ledger could be loaded exactly but disappeared from listing. Define normalization once, support unambiguous old records and reject new conflicting names before save.
- **D213 · Medium.** At `cli/src/core/state.ts:1238–1276` every JSON file became a task. Forking through a session manager in the task store, as at `cli/src/index.ts:640–645`, produced three task rows for two records, including index. A review ledger also appeared as a task. Share the record classification with session listing and test an auxiliary file with invalid JSON independently of actual corrupt tasks.

### DR105 · Distinguish missing, unreadable and incompatible state

**Write boundary** — `cli/src/session.ts`, `cli/test/{state_migration,session_state_v2}.test.ts`. Follow DR104. Require typed failures and verify that a retry can read the original record after a temporary failure.

- **D212 · Medium.** At `cli/src/session.ts:320–335,349–375,738–752` a journal with permissions temporarily removed raised TaskStateReadError on load but returned null on recovery. Restoring permissions recovered the record. A future schema without workspace metadata returned null on both paths while the same version with a workspace produced an upgrade error. An identity mismatch also became null. Preserve read, identity and schema errors separately from absence. Include a missing ID and unsupported-version control, and ensure failed recovery cannot start a replacement session silently.

## Batch 55. Protect the resumed session during daily cleanup

### DR106 · Coordinate startup and collection

**Write boundary** — `cli/src/{index,core/retention}.ts`, `cli/test/retention.test.ts`. Specify when the foreground session becomes protected and which process owns daily work. Check files after the CLI exits, including both pieces of a schema-two session.

- **D214 · High.** At `cli/src/index.ts:241–249,297–328` automatic collection starts without the resumed ID. At `cli/src/core/retention.ts:1442–1447` the daily call omits currentSessionId. With NEXUS_GC=auto, repl --resume old printed a successful restoration, then the old envelope and message journal disappeared. Fresh, pinned and GC-disabled controls survived. Protect the resolved ID before cleanup, including prefix, latest and fork starts. Keep unrelated expired sessions eligible.
- **D215 · Medium.** At `cli/src/index.ts:226–249,363–364,379–380` the deferred import cannot run before the synchronous viewer launch and process exit. An explicit live launch ran a stand-in viewer, left the expired session and recorded no daily summary. The REPL control ran collection. Schedule the bounded work in a process that will actually execute it. Verify one daily pass for both live entry paths and no pass when disabled.

### DR107 · Require deliberate acknowledgement and bound first-run work

**Write boundary** — `cli/src/{index,core/retention}.ts`, `cli/test/retention.test.ts`. Follow DR106. Compare the state file, eligible session and CLI status before and after every transition.

- **D216 · High.** At `cli/src/core/retention.ts:1373–1381,1410–1424` a version-one state file with acknowledged set to the string “false” or an object enabled deletion without NEXUS_GC=auto. Both deleted the aged fixture. A missing file requested acknowledgement. Require literal true in a valid record or explicit opt-in. Test corrupted values and the documented enable and disable paths.
- **D217 · Medium.** At `cli/src/index.ts:1008–1023` gc --dry-run --ack --json persisted acknowledgement, enabling later automatic cleanup. Make incompatible switches fail clearly or return a mutation-free preview. Test both argument orders and a standalone acknowledgement.
- **D218 · Medium.** At `cli/src/core/retention.ts:1419–1438` first-run estimation ignores the caller's deadline. An already expired deadline still produced a full estimate of one reclaimable item. The acknowledged run reported a timeout. Apply the same budget to discovery before acknowledgement and identify incomplete estimates. Verify zero work after an expired deadline and a bounded scan on a large store.

## Batch 56. Make cleanup scope and results explicit

### DR108 · Resolve the intended store and selection

**Write boundary** — `cli/src/{index,core/retention}.ts`, `cli/test/{retention,retention_state_v2}.test.ts`. Follow DR107 and the numeric option fix D02. Use separate disposable home and custom state roots. Compare exact proposed and removed paths.

- **D219 · High.** The stores at `cli/src/session.ts:70–74` and `cli/src/core/state.ts:397–400` honor NEXUS_STATE_DIR. At `cli/src/core/retention.ts:734–745` collection always derived tasks and sessions from home. With an expired record in each root, the CLI deleted the default one and left the configured one untouched. Resolve task and session paths consistently for preview, execution and automatic cleanup. Keep independently located checkpoints explicit.
- **D220 · High.** The help at `cli/src/index.ts:1009` describes temporary Nexus app tests. At `cli/src/core/retention.ts:92–95,770–781` a synthetic ordinary workspace named /tmp/perm-project was selected solely by prefix. Narrow selection to demonstrable test records and document any legacy prefixes. Include unrelated similarly named projects, genuine fixtures, pinned and current controls.

### DR109 · Preserve preview options and disclose incomplete cleanup

**Write boundary** — `cli/src/index.ts`, `cli/test/retention.test.ts`. Follow DR108. Check stdout, stderr, JSON, exit code and the resulting files.

- **D221 · High.** At `cli/src/index.ts:1042–1052` the preview for --only-test-pollution --max-age-days 3 recommended bare nexus gc. The restricted preview selected zero items and the suggested default policy selected one. The proposed command drops both filters and can remove ordinary expired records outside the preview. Print an equivalent command with only --dry-run removed, or instruct the operator to repeat the same arguments without that flag. Compare selected sets for default, restricted and custom limits.
- **D222 · Medium.** With a second process holding the store guard, the CLI printed “Garbage Collection Complete”, reported zero reclaimed and exited zero. The JSON form included a busy-store error but also exited zero. Surface partial failure from `cli/src/core/retention.ts:868–891` at `cli/src/index.ts:1034–1064`. Distinguish a successful empty plan from failed or skipped work and verify a successful retry after release.

## Batch 57. Retain whole session records

### DR110 · Respect protection metadata before deletion

**Write boundary** — `cli/src/core/retention.ts`, `cli/test/retention_state_v2.test.ts`. Follow DR108 and DR99. Specify unreadable, unknown, current, pinned and eligible states. Test the exact records and files selected in both preview and real cleanup.

- **D223 · High.** At `cli/src/core/retention.ts:201–225,347–355,385–404,449–476` metadata read failure leaves pinned false. An expired pinned task and an expired pinned session with temporarily unreadable envelopes were deleted with zero errors. A truncated record was also collected. Readable pinned controls survived. Preserve records when protection cannot be determined, report the skip and retry after access returns. Include malformed small and large envelopes.
- **D224 · High.** The fallback scan at `cli/src/core/retention.ts:484–527` interprets ledger JSON as independent sessions even though `cli/src/session.ts:108–116` excludes those files. Collection removed an expired diff ledger written by SessionDiffTracker while the pinned session survived. Bind each review artifact to its owner for protection and collection. Exercise pinned, current, idle and expired records with real ledgers.

### DR111 · Account for operation diffs and reconcile the cache

**Write boundary** — `cli/src/core/retention.ts`, `cli/test/retention_state_v2.test.ts`. Follow DR110 and DR104. Verify counts, retained files and lookup immediately after collection.

- **D225 · Medium.** The writer at `cli/src/sidecar.ts:1259–1272` uses the per-session directory at `cli/src/session.ts:480–485`. Companion discovery at `cli/src/core/retention.ts:132–175` omitted a 10,000-byte operation diff from both totals and left it behind after removing its session. An orphan directory also survived a zero-byte cap. Specify owner-aware accounting, guarded removal and interrupted cleanup retry. Protect active records and unrelated files.
- **D226 · Medium.** At `cli/src/core/retention.ts:457–472,1305–1336` cleanup reconciles by logical ID while `cli/src/session.ts:216–226,590–594` indexes by physical task key. Removing session visible stored under physical left physical in the cache and resolution still returned visible. Delete only the matching physical entry and verify lookup without first listing sessions. Include equal IDs, alias collisions and companion deletion failure.

## Batch 58. Keep review evidence attached to its owner

### DR112 · Bind baselines to complete session and workspace identity

**Write boundary** — `cli/src/core/{session_diff,engineering_review}.ts`, `cli/test/session_diff_review.test.ts`. Coordinate with DR98, DR104 and DR110. Require explicit ownership before applying any saved edit to disk. Test old-format records and identify ambiguous ownership before migration.

- **D227 · High.** At `cli/src/core/session_diff.ts:156–158,395–400,460–480` two saved session IDs sharing their first 120 characters mapped to one ledger. Rebinding to the second ID inherited the first session's app edit. Revert replaced new with old. Distinct short IDs returned NOT_SESSION_OWNED. Use collision-resistant storage and validate the full stored identity on read. Check the analogous naming at `cli/src/core/engineering_review.ts:289–291,1459–1489`.
- **D228 · High.** At `cli/src/core/session_diff.ts:417–423,460–480,736–785` moving a tracker from A to B reloaded A's edit by session ID alone. An independently created app in B happened to contain the same final bytes. Revert returned REVERTED and changed B to A's baseline, leaving A untouched. Partition review state by workspace and verify on reload. Test switching back, matching and differing bytes, and the normal same-workspace revert.

## Batch 59. Collect and replay flight logs accurately

### DR113 · Include workspace flights and recheck their identity

**Write boundary** — `cli/src/{index,core/retention}.ts`, `cli/test/{retention,flight_exclude}.test.ts`. Follow DR109 and DR111. Use real FlightRecorder files in temporary Git workspaces. Verify eligibility and exact byte totals through both API and CLI.

- **D229 · Medium.** At `cli/src/flight.ts:109–115` recordings live under the workspace as documented in `docs/STATE_COMPATIBILITY.md:47`. The CLI at `cli/src/index.ts:1026–1032` omits workspace, selecting the home fallback at `cli/src/core/retention.ts:734–750`. A workspace-aware plan found one expired log. Running gc there left it untouched. Resolve the intended workspace consistently for preview and execution. Keep other workspaces out of scope.
- **D230 · High.** At `cli/src/core/retention.ts:666–695,709–720,1179–1188,1252–1267` flights lack the stale-plan check used for sessions. Appending a second event after planning grew a log from 289 to 580 bytes. Cleanup removed it, reported 289 bytes and returned no error. Preserve appended, replaced and actively recorded logs. Count only confirmed removals and check an unchanged closed log.

### DR114 · Reconstruct flight status and isolate malformed records

**Write boundary** — `cli/src/{flight,index}.ts`, `cli/test/flight_sanitization.test.ts`. Follow DR113. Define how the manifest represents multiple starts, missing events and a terminal failure. Keep closure and outcome distinct from chain integrity.

- **D231 · Medium.** At `cli/src/flight.ts:287–301,367–376,426–445,459–488` list and load use the initial in_progress status even after a successful or failed session_end. The flights command at `cli/src/index.ts:1413–1421` displayed both closed recordings as IN_PROGRESS. A log with one turn and no start or end loaded as completed. Derive the displayed state from recorded events. Test open, successful, failed, resumed and incomplete recordings.
- **D232 · Medium.** At `cli/src/flight.ts:434–446` a parsed start payload with a flight ID but no recordedAt or status reached sorting and display at `cli/src/index.ts:1413–1418`. A single malformed log made flights exit one and prevented listing four readable logs. Validate per file and report the incomplete entry separately. Include a truncated first line and a valid neighboring recording.

### DR115 · Surface replay failures to people and scripts

**Write boundary** — `cli/src/index.ts`, `cli/test/flight_sanitization.test.ts`. Follow DR114. Assert text, stderr and exit status with --delay 0.

- **D233 · Medium.** At `cli/src/index.ts:1453–1464` a failed tool result with empty output and a recorded “missing input file” error replayed as a cross followed by “ok”. A failed session_end printed green “Flight Completed”. Render the stored failure and terminal outcome, using bounded sanitized text. Test empty successful output separately.
- **D234 · Medium.** At `cli/src/index.ts:1431–1470` replay of a nonexistent flight printed a replay error but exited zero. Return a nonzero status on replay failure, keeping successful playback of a recorded failure distinguishable. Test absent, unreadable and valid recordings.

## Batch 60. Preserve workspace state on rollback

### DR116 · Resolve the intended checkpoint and protect existing files

**Write boundary** — `cli/src/checkpoint.ts`, `cli/test/checkpoint_restore.test.ts`. Follow DR01. For each refusal compare staged entries, file bytes, modes and untracked inventory before and after. Run both root and subdirectory cases.

- **D235 · High.** At `cli/src/checkpoint.ts:1128–1136,1262–1265` a newer checkpoint named “follow <older ID>” matched a request for the full older ID. Restore wrote v2 instead of v1. Resolve exact IDs across the list first. Require a unique partial match and reject blank input. Test exact selection, ambiguous names and a unique abbreviation for both restore and diff.
- **D236 · High.** At `cli/src/checkpoint.ts:781–794,1318–1326` the ignore-rule check returns early without a directory obstruction. Adding local/ to a tracked .gitignore after capture protected local/data until rollback restored the old rules and deleted it. Freeze the protected set before checkout and refuse unsafe cleanup. Extend `cli/test/checkpoint_restore.test.ts:2039–2058` with no obstruction and nested rules. Ordinary new unignored files should still roll back.
- **D237 · High.** At `cli/src/checkpoint.ts:781–785,1302–1306,1318–1323` an ordinary ignored file at a formerly tracked path was overwritten. Stage removal, create an ignored local replacement and restore. Preflight direct file collisions independently of directory obstructions and later cleanup. Repeat with unchanged ignore rules supplied via Git excludes and with an ordinary tracked edit as control.
- **D238 · High.** At `cli/src/checkpoint.ts:1266–1271,1335–1345` a plain-directory checkpoint restored after Git initialization deleted a currently ignored file. A separate fixture left a new staged file missing on disk. Recheck repository identity at restore and refuse incompatible transitions before cleanup. Cover initialization with a fresh manager and a long-lived manager, plus unchanged plain directories.

### DR117 · Verify snapshot contents and both Git trees

**Write boundary** — `cli/src/checkpoint.ts`, `cli/test/checkpoint_restore.test.ts`, `docs/STATE_COMPATIBILITY.md`. Follow DR116. Specify the versioned manifest, existing record behavior and recovery path before writing tests.

- **D239 · High.** At `cli/src/checkpoint.ts:974–985,1308–1323` the stash working tree is installed as the index and checked out. An immediate restore changed staged “stage” to “work” while disk also read “work”. Capture distinct index and working trees explicitly. Compare Git index object IDs, staged and unstaged diffs, deletions and modes after restore. Include a clean merge commit and sibling staging as controls.
- **D240 · High.** At `cli/src/checkpoint.ts:629–636,1030–1042,1325–1330` truncating one saved untracked file to zero bytes produced successful restore and an empty working file. Record and verify content digests and entry types before any mutation. Test truncation, same-length corruption, genuinely empty files and a legacy record without integrity evidence. Specify how users can distinguish unverified recovery.

## Batch 61. Show what rollback will change

### DR118 · Match comparison coverage to restore scope

**Write boundary** — `cli/src/{checkpoint,slash/workspace_commands}.ts`, `cli/test/checkpoint_restore.test.ts` and `cli/test/slash_router.test.ts`. Follow DR117. Test both current comparisons and pairs of distinct IDs.

- **D241 · Medium.** At `cli/src/checkpoint.ts:1146–1166` Git diff omits captured untracked content. A draft changed from v1 to v2 returned an empty diff in both modes. At `cli/src/slash/workspace_commands.ts:311–316` that becomes “No changes”. Compare the manifests and current files too. Cover additions, removals, binary changes and modes, preserving output protections. If incomplete, disclose the missing coverage.
- **D242 · Medium.** At `cli/src/checkpoint.ts:1153–1166` running Git diff inside a subdirectory still included a changed sibling outside the workspace. Restrict both comparisons to literal workspace paths. Require empty output for sibling-only edits and retain in-scope changes, including filenames with spaces.

## Batch 62. Reconcile checkpoint storage

### DR119 · Recover from failed publication

**Write boundary** — `cli/src/checkpoint.ts`, `cli/test/checkpoint_snapshot_confinement.test.ts`. Follow DR118. Inject local I/O failures and reopen the manager each time.

- **D243 · Medium.** At `cli/src/checkpoint.ts:1021–1043` final JSON publication falls outside snapshot cleanup. Failing the manifest rename left a Git ref and a snapshot directory with zero listed checkpoints. Reconcile all newly created resources after a failed publication. Distinguish failure before rename from a durability error after rename at `cli/src/core/durable_file.ts:150–154`. Preserve a published record and any earlier checkpoint.

### DR120 · Keep failed pruning recoverable

**Write boundary** — `cli/src/{checkpoint,repl,slash/workspace_commands}.ts`, `cli/test/{checkpoint_git_hook,checkpoint_snapshot_confinement,checkpoint_prune}.test.ts`. Follow DR119. Repeat every failure after removing its cause. Verify remaining files and ref values independently of counters.

- **D244 · Medium.** At `cli/src/checkpoint.ts:1215–1239` failing snapshot removal after metadata deletion reported zero pruned. A retry reported no work while the snapshot remained. Keep durable cleanup information until all steps complete. Require exactly one eventual removal and an idempotent third run.
- **D245 · Medium.** At `cli/src/checkpoint.ts:1192–1196,1215–1237` temporarily absent Git metadata let pruning report one removal while the ref survived and its record disappeared. Retain Git-backed records until their repository can be reconciled. Test an unavailable repository alongside an independent plain snapshot.
- **D246 · High.** At `cli/src/checkpoint.ts:1197–1214` pruning a checkpoint whose ref had moved to a later commit deleted the replacement. Compare the ref with the manifest’s expected object and use that identity for conditional deletion. Preserve the ref and report conflict on prior drift or a concurrent move. Test a matching ref too.
- **D247 · Medium.** At `cli/src/checkpoint.ts:1243–1247` partial failure is encoded only in text. The REPL prints a green check at `cli/src/repl.ts:2082–2083` and the slash handler at `cli/src/slash/workspace_commands.ts:319–320` inherits success from `cli/src/slash/catalog.ts:81`. Propagate structured failed IDs and actual retained counts. Assert failure styling and status for total and partial failure and success for an empty selection.

## Batch 63. Recover approved batches exactly once

### DR121 · Distinguish persisted intent from permission to start

**Write boundary** — `cli/src/{batch,batch_plan,core/operation,core/operation_schema,core/operation_runner}.ts`, `cli/test/{batch_plan_execution,batch_plan_acceptance,batch_lifecycle}.test.ts`, `docs/STATE_COMPATIBILITY.md`. Follow DR40–DR41. Specify preparation, admission and interrupted states before implementation. Retain the policy durability barrier. Test restart at each write, a real process exit, two competing clients and existing records.

- **D248 · High.** After one completion, moving only the operation JSON aside left acceptance and admission intact. Repeating acceptance correctly warned to restore the operation, yet `cli/src/core/operation_runner.ts:2490–2498` had already saved a new runnable record before `cli/src/batch_plan.ts:611–623` refused admission. The next retry showed RUNNING. Resume at `cli/src/batch.ts:320–339` completed a second execution. Preserve the missing-record diagnostic across retries, including generic operation resume. Count exactly one dispatch across all attempts. Restoring the original record must recover its original result.
- **D249 · High.** Changing a tracked file between acceptance and reservation caused `cli/src/batch_plan.ts:627–632` to refuse the dirty base. The saved operation still reported RUNNING and recommended resume. At `cli/src/batch.ts:296–316,320–339` resume skipped the refused preparation and completed with one dispatch while the base remained dirty. Require evidence of successful preparation or repeat all outstanding checks under the operation guard. Assert zero dispatches before admission, an actionable state after refusal, and normal recovery for a genuinely admitted run.

### DR122 · Replay a completed decision from its retained record

**Write boundary** — `cli/src/{batch,batch_plan}.ts`, `cli/test/{batch_plan_acceptance,batch_plan_execution}.test.ts`. Follow DR121. Keep replay separate from starting new work.

- **D250 · Medium.** At `cli/src/batch.ts:250–268` a completed operation and its self-contained acceptance remained readable. Moving only the original proposal aside caused replay to fail at `cli/src/batch_plan.ts:554–564` before the prior acceptance was read. Match retained draft, review and operation digests and return the historical result with no new dispatch. Reject mismatched digests and handle a missing operation per D248.

## Batch 64. Validate and inspect batch plans

### DR123 · Validate the translated checks at draft creation

**Write boundary** — `cli/src/{batch_plan,batch_plan_execution,core/operation_verification}.ts`, `cli/test/{batch_plan,batch_plan_execution}.test.ts`. Follow DR122. Test both imported and generated plans and retain explicit diagnostics for previously saved drafts.

- **D251 · Medium.** At `cli/src/batch_plan.ts:22–24,161–184,283–287` eight checks per scope are allowed. One final check plus eight on each of two units saved and reopened. Flattening at `cli/src/batch_plan_execution.ts:46–50` produced 17 checks, rejected by `cli/src/core/operation_verification.ts:4,33–36` at execution. Enforce the total before saving and verify exactly 16 still map with distinct scoped IDs.
- **D252 · Medium.** At `cli/src/batch_plan.ts:115–120,172–177` a 501-character expectation, multiline expectation and tabbed command each produced a readable draft. The purpose and command parsers at `cli/src/core/operation_verification.ts:45–46` rejected all three. Use the executable field rules before review. Test 500 and 501 characters, embedded controls and legitimate multiline prose outside executable fields.

### DR124 · Avoid unintended proposal and review requests

**Write boundary** — `cli/src/{batch_command,batch_plan}.ts`, `cli/test/batch_plan_command.test.ts`. Follow DR123. Count proposal and review calls and compare the store inventory before and after every command.

- **D253 · Medium.** At `cli/src/batch_command.ts:44–47,78–84,112–115` the outer action is normalized while nested actions retain case. Both plan SHOW and plan Accept with valid arguments invoked the proposal callback and saved unrelated drafts. Recognize reserved actions consistently or reject them locally. Include mixed case, invalid arity and an ordinary objective.
- **D254 · Medium.** At `cli/src/batch_command.ts:68–73` a review callback ran once for an already accepted plan and once for a draft with a blocking review. Both responses were discarded at `cli/src/batch_plan.ts:499–506`. Check eligibility before requesting a review and retain the guarded check at publication for concurrent changes. Expect zero calls for known refusals and one for an eligible draft.

### DR125 · Provide complete inspection within the sidecar limit

**Write boundary** — `cli/src/{batch_command,slash/extension_commands}.ts`, `cli/test/{batch_plan_command,sidecar}.test.ts`, `docs/USER_MANUAL.md`. Follow DR124. Keep the transport limit and existing output protections.

- **D255 · Medium.** The workflow at `docs/USER_MANUAL.md:619–621` requires the displayed plan and digest. At `cli/src/batch_command.ts:87–98` a valid draft produced 34,259 characters. Formatting its slash result at `cli/src/sidecar.ts:1711,1729–1737,1777–1780` removed the digest and part of the plan. Repeating show returns the same prefix. Provide bounded pages or a private complete export tied to the draft and review digests. Verify retrieval of the last unit and all review findings through the TUI, including Unicode and short-plan controls.

## Batch 65. Report batch outcomes consistently

### DR126 · Report the latest attempt and the required decision

**Write boundary** — `cli/src/{batch,batch_command}.ts`, `cli/test/{batch_plan_execution,batch_lifecycle}.test.ts`. Follow DR125. Compare live output with results after reopening the durable operation.

- **D256 · Medium.** At `cli/src/batch.ts:155–165` the check summary reads only integrated receipts. A required local verifier returning failure retained a failed candidate and blocked its unit, yet the same output called the check PENDING. Bind displayed outcomes to the latest relevant candidate and attempt. Distinguish an actual failure from an unstarted check and test successful retry and waiver.
- **D257 · Medium.** At `cli/src/batch.ts:167–168` the blocked result recommended ordinary resume. Following that instruction returned BLOCKED with no new attempt. Show the outstanding decision ID and how to inspect and resolve it before resuming. Preserve straightforward resume guidance for a paused batch without a decision.

### DR127 · Align read-only inspection across interactive clients

**Write boundary** — `cli/src/{repl,sidecar,slash/catalog}.ts`, `cli/test/{batch_lifecycle,sidecar}.test.ts`. Follow DR126 and serialize shared REPL edits with DR120.

- **D258 · Medium.** At `cli/src/repl.ts:119` list, status, results and validate were allowed in read-only mode. At `cli/src/sidecar.ts:93,1126–1128` all four were refused. Both allowed plan show. The existing test at `cli/test/batch_lifecycle.test.ts:80–96` calls the router directly after testing the REPL predicate. Share inspection classification and exercise the actual sidecar entry point. Verify matching results and zero executor or proposal calls. Keep run, resume and cancellation unavailable in read-only mode.

## Batch 66. Consume decisions once and preserve reviewer independence

### DR128 · Reconcile unit decisions with the operation summary

**Write boundary** — `cli/src/core/{scheduler,operation_runner,operation_schema}.ts`, `cli/test/{convergence_scheduler_properties,operation_schema}.test.ts`. Follow DR121. Specify the invariant in [execution convergence](../EXECUTION_CONVERGENCE.md) using its decision contract at `docs/EXECUTION_CONVERGENCE.md:93–108`. Drive decisions through the store with automatic resume disabled. Reload between choices.

- **D259 · High.** With two blocked units, assigning one left its prior decision in the operation summary at `cli/src/core/scheduler.ts:588–599`. After reload, selecting cancel on that same ID reached the operation-level fallback at `cli/src/core/scheduler.ts:439–460` and cancelled the operation. Remove consumed IDs on every path. Accept only genuine operation-wide choices in the fallback. Verify a stale choice returns rejection without changing saved bytes, the other unit remains actionable and a real operation-level cancellation still works.
- **D260 · Medium.** Dropping an advisory unit at `cli/src/core/scheduler.ts:511,564–566` removes its decision but leaves its status BLOCKED. After assigning the remaining required unit, the check at `cli/src/core/scheduler.ts:593–598` kept the operation BLOCKED with two obsolete choices. Exclude dropped work when deriving outstanding obligations. Test both resolution orders, reload, and completion with the advisory drop preserved in history.

### DR129 · Enforce independent review throughout scheduling

**Write boundary** — `cli/src/{operation_cli,core/operation,core/scheduler,core/operation_schema}.ts`, `cli/test/{convergence_scheduling,convergence_scheduler_properties,operation_cli_validate}.test.ts`. Follow DR128. Apply `docs/EXECUTION_CONVERGENCE.md:162–164` to ordinary operations and approved batches. Record actual model assignments across retries.

- **D261 · High.** At `cli/src/core/operation.ts:945–954` independentOf checks only that the source exists. A review declared before its source with no dependency validated and ran first. Both units used A despite B being available, and the scheduler completed. At `cli/src/core/scheduler.ts:100–101,121–127,626–627` future model use is unknown. Require source ordering or enforce equivalent mutual exclusion. Test reverse order, concurrent dispatch, self-reference, transitive dependencies and a source that reroutes.
- **D262 · High.** With an explicit dependency and only model A, the ordinary scheduler offered assignment to A despite recording the independence conflict. At `cli/src/core/scheduler.ts:335–344,351–363,403–415,502–508` the stronger exclusion applies only to accepted plans. Applying the saved option and reopening the operation let the review executor run on A and return COMPLETE. Filter forbidden options, reject obsolete persisted choices and recheck at dispatch. Keep a different qualified model available.

## Batch 67. Respect wait and resource windows

### DR130 · Wake at the operator deadline

**Write boundary** — `cli/src/core/{scheduler,operation_runner}.ts`, `cli/test/convergence_scheduling.test.ts`. Follow DR129. Use a fake clock with an executor call log and persist every wait.

- **D263 · Medium.** The policy at `cli/src/core/operation.ts:267–269` bounds idle time. At `cli/src/core/scheduler.ts:216–229` the bound is checked only while still parked and the wake time can exceed it. A 10-second limit with a 60-second retry delay yielded calls at 0 and 60 seconds and COMPLETE without a decision. The runner slept until the provider deadline at `cli/src/core/operation_runner.ts:709–719`. Wake at the earlier deadline without dispatching early. Test partial elapsed time after reopening, a minimum sleep longer than the remaining time, and explicit keep-waiting.

### DR131 · Retain independent reasons a resource is unavailable

**Write boundary** — `cli/src/core/{resources,operation_runner_revalidation,operation_schema}.ts`, `cli/test/{convergence_scheduling,operation_schema}.test.ts`. Follow DR130. Specify how overlapping observations survive serialization. Verify eligibility and actual dispatch times with an unrelated eligible resource as control.

- **D264 · Medium.** At `cli/src/core/resources.ts:247–258,384–388` the later deadline wins within a single response, but another observation replaces the whole record. Two simultaneous model limits of 60 seconds then one second yielded eligibility at 1.5 seconds. Retain outstanding authoritative deadlines across overlapping requests. Test both arrival orders, derived backoff and expiration.
- **D265 · Medium.** At `cli/src/core/resources.ts:263–288,424–430` a no-capacity catalog update replaced a live model rate limit. A positive capacity update then removed the only remaining record, making the model immediately eligible. Keep catalog and request observations distinct. Test a surviving rate limit, a permanent model refusal and catalog-only recovery.
- **D266 · Medium.** With an expired endpoint outage and a still-active provider-wide 60-second rate limit, a successful reachability probe at 1.5 seconds made the provider eligible. At `cli/src/core/operation_runner_revalidation.ts:23–35` and `cli/src/core/resources.ts:303–309` probe success clears both scopes. Restrict clearing to conditions the probe actually tests. Verify another model under the same provider also waits and a genuinely recovered endpoint can resume.

## Batch 68. Route using current capacity and preference

### DR132 · Refresh discovered resource attributes

**Write boundary** — `cli/src/core/{resources,operation_runner_revalidation,operation_schema}.ts`, `cli/test/convergence_scheduling.test.ts`. Follow DR131. Track which attributes came from configuration and which came from discovery.

- **D267 · Medium.** At `cli/src/core/resources.ts:415–425` catalog updates only add capabilities and fill missing context and pool fields. After a change from 65,536 to 4,096 tokens, reasoning on to off and pool first to second, selection still returned the original pool and qualified this model for reasoning with 32,000 tokens. Refresh discovered values on authoritative changes. Cover explicit configuration, omitted optional fields, restored state and a switch between pools.

### DR133 · Preserve preference order for remaining slots

**Write boundary** — `cli/src/core/{resources,scheduler}.ts`, `cli/test/operation_concurrency.test.ts`. Follow DR132. Use two runnable units with explicit reservations and one slot per resource.

- **D268 · Medium.** At `cli/src/core/resources.ts:353–367` only the chosen resource comes from the sorted candidates. The fallback at `cli/src/core/scheduler.ts:317–321` walks configuration order. With ranks 0, 9 and 1, the two assignments used 0 and 9. Retain the full order described at `docs/EXECUTION_CONVERGENCE.md:155–160`. Test preferred qualifications, rank ties, occupied slots and unavailable alternates.

## Batch 69. Make operation validation predictive

### DR134 · Share graph, policy and entry-point preflight

**Write boundary** — `cli/src/{operation_cli,batch_spec,config,core/operation,core/operation_schema}.ts`, `cli/test/{operation_cli_validate,operation_cli_policy,batch_spec}.test.ts`. Follow DR129 and DR133. Exercise the CLI in text and JSON modes without creating operation state, worktrees or provider requests.

- **D269 · Medium.** At `cli/src/operation_cli.ts:305–317,533–548` operation validate returned valid and exit zero for a self-cycle, an unknown dependency and an all-advisory graph. Construction at `cli/src/core/operation.ts:945–955` refused each. Share graph checks with the batch path at `cli/src/batch_spec.ts:23–32`. Include forward references in an acyclic graph and prohibited required-to-advisory edges.
- **D270 · Medium.** Both validators accepted zero maxRunsPerUnit and a 2,000 ms minimum wait with a 1,000 ms maximum. At `cli/src/core/operation_schema.ts:1148–1169` validation omits these fields. At `cli/src/operation_cli.ts:572` the merge at `cli/src/config.ts:848–870,888–890` rejected both. Align intrinsic and effective policy checks. Include timer limits, zero unknown-resume budget and valid partial overrides.
- **D271 · Medium.** At `cli/src/operation_cli.ts:257–267,543–548` a Git-isolated spec with a typed check returned valid. Run rejects that field unconditionally at `cli/src/operation_cli.ts:561–564`. Explain the accepted-plan requirement during ordinary CLI validation. Preserve typed checks through the reviewed entry point.

### DR135 · Validate resource declarations and requirements before scheduling

**Write boundary** — `cli/src/{operation_cli,core/resources,core/operation_schema}.ts`, `cli/test/{operation_cli_validate,operation_schema,batch_spec}.test.ts`. Follow DR134. Apply the same structural checks to ordinary and batch inputs. Keep validation offline.

- **D272 · Medium.** At `cli/src/operation_cli.ts:346–351` known requirement keys pass without value validation. A numeric capabilities value of 12 validated through both paths and then failed iteration at `cli/src/core/resources.ts:331–335`. Check element types and bounds before scheduling. Include malformed independentOf and minContext plus an empty capabilities list.
- **D273 · Medium.** At `cli/src/operation_cli.ts:293–304` a resource list containing an empty object passed both validators. Normalization requires an endpoint or provider at `cli/src/operation_cli.ts:357–369`. Validate the necessary fields and reference formats, retaining provider-based defaults and implicit resources when the list is omitted.
- **D274 · Medium.** At `cli/src/core/operation_schema.ts:918–920,1214–1218` slot checks do not enforce unique resource IDs. Two resources named R with different models and capabilities validated and persisted. The selected assignment recorded M2 while lookup at `cli/src/core/resources.ts:211–213` returned M1 with no tools. Reject duplicates before selection and diagnose ambiguous historical records. Test distinct IDs for the same model as a control.

## Batch 70. Retain driver and decision state across restarts

### DR136 · Check existing ownership before assigning a driver

**Write boundary** — `cli/src/core/{operation_runner,driver_identity}.ts`, `cli/test/{goal_driver_identity,stale_driver_prepare_override}.test.ts`. Follow DR128. Use a child process owned by the test and a separate store. Compare lock ownership and persisted identity at every return.

- **D275 · High.** With a live child recorded as driver and no lock, ordinary recovery refused to run. Explicit resume stamped the caller at `cli/src/core/operation_runner.ts:2431–2433` before checking the prior identity at `cli/src/core/operation_runner.ts:2380–2384`. The fixture executor ran once and completed. Check the recorded owner first. Extend `cli/test/goal_driver_identity.test.ts:295–309` to explicit resume, including zero prepare and executor calls. Retain explicit recovery after the owner exits.

### DR137 · Preserve blocked decisions and intentional waits

**Write boundary** — `cli/src/core/{operation_runner,driver_identity,operation_schema}.ts`, `cli/test/{stale_driver_prepare_override,operation_entry_integrity,convergence_scheduling}.test.ts`, `docs/STATE_COMPATIBILITY.md`. Follow DR136 and DR130. Specify safe migration for old waiting records without a clean handoff marker.

- **D276 · High.** At `cli/src/core/operation_runner.ts:2395–2422` unattended recovery of a stale driver with no running unit produced operation#stale-driver and zero calls. A second unattended drive ran the unit and completed without a decision. At `cli/src/core/operation_runner.ts:470–477,535–558` the runner recomputes scheduling despite that outstanding operation-wide choice. The same happened after the iteration bound produced operation#not-converging. Preserve unresolved decisions on repeated entry and require an acknowledged transition before dispatch. Test both causes, explicit stop and approved continuation.
- **D277 · Medium.** A child returned WAITING normally with exit zero when a 120-second delay exceeded the 60-second in-process limit. At `cli/src/core/operation_runner.ts:709–714,2503–2511` the record kept the exiting driver's identity. The next process displayed PAUSED and unattended recovery turned it into a stale-driver block with no wait at `cli/src/core/operation_runner.ts:2307–2323`. Persist a deliberate handoff with its deadline. Test normal exit, early re-entry, expiry and a real interrupted run separately. Keep the interaction described at `docs/EXECUTION_CONVERGENCE.md:146–148`.

## Batch 71. Recover completed work at the right stage

### DR138 · Reconcile cancellation against durable integration progress

**Write boundary** — `cli/src/core/{operation_runner,operation_git,scheduler}.ts`, `cli/test/{v132_01_remaining_crash_recovery,operation_concurrency}.test.ts`. Follow DR137. Count implementation, reviewer, verifier and merge calls independently. Compare branch ancestry, candidate identity, saved receipts and worktree contents.

- **D278 · High.** Cancelling on WORK_INTEGRATED left one durable receipt and a RUNNABLE unit. At `cli/src/core/scheduler.ts:797–801` cancellation resets every running unit. At `cli/src/core/operation_runner.ts:2070–2099,2176–2194` receipt reconciliation requires RUNNING. Explicit resume reran the implementation and blocked on a quality change identity collision. Restore completion from the matching receipt before any redispatch. Assert one implementation and one merge across repeated resumes, with a mismatched receipt as a refusal control.
- **D279 · Medium.** Cancelling one stage earlier on INTEGRATION_QUEUED left a frozen result but no integration receipt. The cancellation path at `cli/src/core/operation_runner.ts:1384–1395,2248–2253` disposed the clean worktree. Recovery at `cli/src/core/operation_runner.ts:2198–2206` skipped the RUNNABLE unit and reported that the worktree had been removed outside Nexus. Preserve or reconstruct the exact candidate for an explicit integration resume. Test a missing external worktree separately and keep genuinely unfinished work resumable.

### DR139 · Reconstruct the original verification receipt

**Write boundary** — `cli/src/core/operation_runner.ts`, `cli/test/{operation_verification_recovery,v132_01_remaining_crash_recovery}.test.ts`. Follow DR138. Compare the same operation at uninterrupted completion and after reopening a snapshot taken immediately after receipt publication.

- **D280 · Medium.** At `cli/src/core/operation.ts:490–505` the integration receipt retains the unit's tests. At `cli/src/core/operation_runner.ts:2183–2188` reconstruction omitted them. Both runs completed but only the uninterrupted unit result contained verification and its binding limitations. Carry forward the exact recorded fields, including a false definitionBound value. Preserve absence for a legacy receipt with no tests and confirm that recovery makes no new executor call.

## Batch 72. Respect goal lifecycle during operation resume

### DR140 · Apply the same lifecycle rules at every entry point

**Write boundary** — `cli/src/{goal,operation_cli,core/operation_runner_persistence}.ts`, `cli/test/{goal_lifecycle,operation_entry_integrity}.test.ts`. Follow DR139. Use the same stored record for goal commands and generic operation commands. Check exit status, durable state and dispatch counts.

- **D281 · High.** At `cli/src/goal.ts:268–270` goal resume refused a goal cancelled by GoalOrchestrator. At `cli/src/operation_cli.ts:613–625` generic operation resume changed that record from CANCELLED to RUNNING and then BLOCKED in a fixture with no resources. Enforce terminal goal cancellation under the driver lock. Extend `cli/test/goal_lifecycle.test.ts:563–578` to the generic CLI and preserve explicit resume for resumable batches.
- **D282 · High.** The no-ID restart workflow at `docs/EXECUTION_CONVERGENCE.md:218–222` selects waiting or running work. At `cli/src/core/operation_runner_persistence.ts:463–465` it also selected an intentionally paused goal. The prepare callback at `cli/src/operation_cli.ts:613–625` cleared the pause and the no-resource fixture advanced to BLOCKED. Require explicit selection to release a deliberate pause. Test an older waiting operation alongside a newer paused one and a store containing only paused work.

## Batch 73. Preserve goal evidence and operator choices

### DR141 · Report goal acceptance separately from completed execution

**Write boundary** — `cli/src/{goal,operation_cli,core/operation_runner_execution}.ts`, `cli/test/{goal_pa3_completion,goal_lifecycle,operation_verification_recovery}.test.ts`. Follow DR140. Specify one acceptance verdict and retain the underlying scheduler state for diagnosis.

- **D283 · High.** On a completed team graph without the tester receipt, `cli/src/goal.ts:62–78,223–228` returned BLOCKED alongside nested operation.status COMPLETE. Both generic operation status and resume printed COMPLETE and exited zero via `cli/src/operation_cli.ts:434–445,761–768`. Carry the goal verdict and missing evidence through generic output and completion exit codes. Test missing review, missing receipt, open scope and a fully accepted goal.
- **D284 · High.** At `cli/src/goal.ts:50–53` a passing synthetic receipt explicitly marked filtered or isDeliverableBound false still yielded COMPLETE. A false definitionBound correctly blocked. The tester checks at `cli/src/core/operation_runner_execution.ts:772–780,793–802` distinguish these flags. Bind the goal verdict to qualifying evidence for the deliverable. Test explicit negative flags, an earlier qualifying attempt followed by a filtered result and legacy records separately. These probes exercised the acceptance function directly.
- **D285 · Medium.** At `docs/USER_MANUAL.md:609–611` the completion promise requires verified or accepted descoped requirements. In `cli/src/core/objective.ts:70–73` an ordinary implemented requirement counts as done. A separate test at `cli/test/goal_lifecycle.test.ts:462–485` expects completion with that status and a passing overall verifier. Resolve the specification conflict explicitly. Document and test the agreed distinction between per-requirement and overall verification, including hard constraints.

### DR142 · Preserve explicit scope decisions during status reads

**Write boundary** — `cli/src/goal.ts`, `cli/test/{goal_ledger_propagation,goal_lifecycle}.test.ts`. Follow DR141. Compare saved requirements before and after repeated status, list and implicit target selection.

- **D286 · Medium.** At `cli/src/goal.ts:112–131,145–149,217–219` reading status folded earlier child evidence over an operator-accepted descope. The stored status went from descoped to implemented while operatorAccepted remained true. Implicit target selection at `cli/src/goal.ts:192–194` also undid a proposed descope before acceptance. Preserve operator scope decisions until explicitly superseded. Exercise both pending and accepted states with older implementation evidence, and retain normal progress folding for open requirements.

## Batch 74. Make worker startup cancellable

### DR143 · Recheck the caller after startup and isolate worker failures

**Write boundary** — `cli/src/tools.ts`, `cli/test/engine_handshake.test.ts`. Specify per-caller cancellation separately from the shared worker handshake. Repeat batches 74 and 76 on Node 22 and 24.

- **D287 · High.** At `cli/src/tools.ts:1432–1452,1506,1524–1528` a caller aborted between hello and its reply missed the listener. The fixture logged write_file, changed the target and returned success. Recheck cancellation before dispatch. Block hello with a latch, cancel one of two waiting callers, release hello and assert only the live request reaches the worker. Retain cancellation after dispatch.
- **D288 · Medium.** At `cli/src/tools.ts:1199–1203,1337–1352,1380–1383` a disconnect on the first hello cached the startup error across processes. A second call failed without another hello. Resetting the handshake allowed the third call to succeed. Invalidate transient failures with the worker generation. Require one fresh handshake on the next independent call, no implicit replay and continued rejection of incompatible versions or roles.

### DR144 · Drain diagnostics and validate replies

**Write boundary** — `cli/src/tools.ts`, `cli/test/{engine_handshake,rpc_worker_timeout}.test.ts`. Follow DR143. Specify valid worker reply shapes and bound diagnostic storage.

- **D289 · Medium.** At `cli/src/tools.ts:1115–1154` the persistent worker pipes stderr without draining it. A fixture flushing 1 MiB before replying timed out after six seconds. Drain from launch through shutdown, retaining only bounded safe diagnostics if needed. Test repeated large bursts, normal replies and a truly silent timeout.
- **D290 · High.** At `cli/src/tools.ts:1246–1271` an object containing only the pending ID completed write_file successfully with undefined output. Disk still held the original bytes. Require a valid success or failure envelope before settling. Treat malformed mutation acknowledgements as unknown. Cover absent fields, contradictory fields, permitted nulls, empty strings and valid errors.

## Batch 75. Bind file changes to observed versions

### DR145 · Record only versions established by the operation

**Write boundary** — `cli/src/{tools,core/concurrency}.ts`, `core/src/file_ops.rs` including Rust tests and `cli/test/collaboration_concurrency.test.ts`. Follow DR144 and DR56. Serialize with other native file changes. Specify how the worker conveys a version or verified absence, including compatibility with older replies.

- **D291 · High.** At `cli/src/tools.ts:2282–2292` and `cli/src/core/concurrency.ts:262–278` the bridge sampled disk again after the RPC. A peer write injected after a successful read or write response but before bookkeeping became the trusted baseline. The next overwrite replaced the peer bytes. Bind the baseline to the actual version read or committed, including the write digest at `core/src/file_ops.rs:688–706`. Test both windows with barriers, unchanged files and a deliberate reread.
- **D292 · High.** At `cli/src/tools.ts:2283–2286` file_info after a peer edit refreshed the content baseline without showing the changed content. An overwrite then succeeded. Keep metadata observations separate from the last content version. Test same-size edits, deletion and an explicit fresh content read.
- **D293 · High.** At `cli/src/tools.ts:2286–2289` batch_read refreshed every requested path. A peer replaced text with binary data. The worker reported a failed entry with empty content at `core/src/file_ops.rs:1752–1788`, yet the next overwrite succeeded. Update only verified successful entries. Test mixed success, omitted paths and complete failure.
- **D294 · High.** At `core/src/file_ops.rs:551–554` and `cli/src/tools.ts:2282–2292` read_file reported a missing file but the bridge retained no absence precondition. A peer then created it and write_file with overwrite enabled replaced it. Record definitive absence using a typed result. Test concurrent creation, an uncontested create and unrelated read errors that cannot establish absence.

### DR146 · Preserve conflict checks across path and size boundaries

**Write boundary** — `cli/src/core/concurrency.ts`, `cli/test/collaboration_concurrency.test.ts`. Follow DR145. State which destructive operations require a verified live version. Assert exact bytes after every refusal.

- **D295 · High.** At `cli/src/core/concurrency.ts:102–108,297–303` the prefix test excluded the ordinary in-workspace name `..notes`. Reading it, changing it externally and overwriting succeeded while the ordinary name control conflicted. Compare complete path components. Cover nested dot-prefixed names and retain parent traversal rejection.
- **D296 · High.** At `cli/src/core/concurrency.ts:26,133–142,389–418` a small file replaced by 9 MiB of peer data lost its live digest. Both overwrite and delete succeeded in independent runs. Require bounded streaming verification or refuse unsafe operations when identity is unknown. Test below, at and above 8 MiB, including unchanged large files.
- **D297 · High.** At `cli/src/core/concurrency.ts:416–438` delete checks only a baseline that previously existed. After a successful delete, a peer recreated the path and a second delete removed the replacement. The same happened after file_info reported absence. Reject absent-to-present transitions until explicitly refreshed. Retain ordinary deletion and an already absent retry.

## Batch 76. Reconcile uncertain mutations

### DR147 · Prove edit outcomes before retrying

**Write boundary** — `cli/src/core/concurrency.ts`, `cli/test/collaboration_concurrency.test.ts`. Follow DR146. Specify a mutation identity and expected post-edit version, with an explicit unresolved outcome when evidence is insufficient.

- **D298 · High.** At `cli/src/core/concurrency.ts:169–197,308–320` an uncertain replacement of peer with peer2 applied again to peer2 and produced peer22. The old string remains inside the replacement. Record the intended result before dispatch and verify it before replay. Test insertions, deletions, repeated matches and a genuinely unapplied edit.
- **D299 · Medium.** At `cli/src/core/concurrency.ts:184–197,282–285,308–320` an unrelated occurrence of the new text plus disappearance of the old text counted as proof. Starting with lines old and new, a peer changed the first to peer. Retrying old to new yielded ALREADY_APPLIED with the first line still peer. Require evidence for this specific operation. Test an unrelated next edit on the same path, an intervening peer change and an exact retry.

### DR148 · Propagate unknown outcomes through the bridge

**Write boundary** — `cli/src/tools.ts`, `cli/test/{engine_handshake,collaboration_concurrency}.test.ts`. Follow DR147. Carry the operation identity across dispatch, disconnect and reconciliation.

- **D300 · Medium.** At `cli/src/tools.ts:1191–1200,2309–2318` the bridge returned outcomeUnknown on disconnect but classified retries by error text and missed that flag. The fixture wrote the bytes and exited before acknowledgement. An identical retry returned CONFLICT_STALE_READ. Use the typed outcome and verify the intended bytes before replay. Extend `cli/test/engine_handshake.test.ts:49–76` through a second request and assert one physical write. Cover disconnect before mutation and a peer edit after disconnect.

## Batch 77. Return accurate file pages

### DR149 · Define unambiguous byte and line ranges

**Write boundary** — `core/src/file_ops.rs` with native tests, `cli/src/core/capability_definitions/fs.ts` and `cli/test/observation_identity.test.ts`. Follow DR145 and serialize with the other native file slices. Specify the contract at `cli/src/core/capability_definitions/fs.ts:15–39,277–289` and compatibility for existing consumers. Use the three lines a, 雪 and last, each terminated by LF.

- **D301 · Medium.** At `core/src/file_ops.rs:582–601,1819–1826` byte pages (offset 2, length 1) and (offset 3, length 2) returned one and two replacement characters for the same valid 雪 in both read tools. Provide a boundary-safe continuation or reject misaligned ranges with actionable offsets. Test every split of two-, three- and four-byte characters, CRLF boundaries and genuine invalid input separately.
- **D302 · Medium.** At `core/src/file_ops.rs:595–609,1819–1833` offset 6 and length 4 returned last as line 1 and total_lines 1 in both tools. The file has three lines. Identify page-relative coordinates explicitly, expose the consumed byte span and continuation, and reserve file totals for known values. Test pages starting midway through a line, final pages and a batch line cap that hides part of a page.
- **D303 · Low.** At `core/src/file_ops.rs:617–635` lines 3 through 1 succeeded with empty content and an inverted range. End line zero also succeeded. Reject invalid one-based ranges and use consistent empty-file bounds. Cover zero, reversed ranges, a valid single line, an end beyond EOF and both empty-file read modes.
- **D304 · Medium.** At `core/src/file_ops.rs:581–609` setting offset zero alongside start_line and end_line both 2 returned all three lines. Reject mixed coordinate systems or specify and implement their intersection. Assert that a requested narrow window never silently expands, including when length alone selects byte mode.

### DR150 · Apply the read limit during batch collection

**Write boundary** — `core/src/file_ops.rs` including tests. Follow DR149. Preserve per-entry error handling and bounded allocation even when the file changes after open.

- **D305 · Medium.** At `core/src/file_ops.rs:1678–1694,1739–1769,1837–1854` metadata gates the read, then the helper collects to EOF before limiting displayed lines. With an initial size of five bytes the helper accepted another 8,388,609 bytes as one line after growth. Use a bounded reader as in `core/src/file_ops.rs:519–528`. Inject growth between stat and collection, require an explicit failed entry and verify the next file remains readable. Test exactly at the cap and a final unterminated line.

## Batch 78. Invalidate stale read results

### DR151 · Verify all inputs to a repeated read

**Write boundary** — `cli/src/core/duplicate_reads.ts`, `cli/test/repeated_calls.test.ts`. Specify when evidence is sufficient to suppress dispatch at `cli/src/agent.ts:4853–4865`. Preserve synchronous duplicate reservations for demonstrably identical parallel reads.

- **D306 · Medium.** At `cli/src/core/duplicate_reads.ts:49–55` replacing a one-byte file with different bytes and restoring its modification time left the fingerprint unchanged. The guard rejected a fresh read while the native worker returned the replacement. Include stronger file identity such as `cli/src/core/observation_identity.ts:41–48`. Test atomic replacement, same-size in-place edits, ordinary growth and unchanged bytes.
- **D307 · Medium.** At `cli/src/core/duplicate_reads.ts:21,41–55` a change to path 17 in a 17-file batch was suppressed. The first 16 stats also displaced a changed workspace identity. Verify every dependency or permit a fresh request when the limit is exceeded. Test changes to the first, sixteenth and last files, removal and reordered paths.
- **D308 · Medium.** At `cli/src/core/duplicate_reads.ts:48–55` directory metadata hid changes to the output of `core/src/search.rs:84–149,426–466`. Appending to a child changed list_dir size_bytes. Creating a grandchild changed file_tree. Both calls were blocked. Track the relevant entries and traversal depth or decline reuse. Test ignored files and a genuinely unchanged directory as controls.

### DR152 · Resolve the file actually read by a shell command

**Write boundary** — `cli/src/core/{duplicate_reads,observation_identity}.ts`, `cli/test/{repeated_calls,observation_identity}.test.ts`. Follow DR151. Specify literal shell operands independently of native file-tool normalization in DR56.

- **D309 · Medium.** At `cli/src/core/duplicate_reads.ts:35–39,49–55` cat a with cwd sub depended on root a, although `core/src/runner.rs:642–650` applies the subdirectory. A quoted x y was split into separate operands and an unrelated x masked changes to x y. Both changed reads were blocked. Resolve cwd and quoted operands exactly or skip suppression when uncertain. Test conflicting root and nested names and quoted paths with spaces.
- **D310 · Medium.** At `cli/src/core/observation_identity.ts:66–72,97–100` a quoted shell name with one leading space lost that space. After cat returned the spaced file, constrained recovery at `cli/src/core/execution_tracking.ts:878–893` refused a first read of the distinct unspaced file. Preserve the unquoted operand verbatim or leave it unclassified. Test both directions with different bytes, trailing spaces and an ordinary same-file reread.

## Batch 79. Recover missed observations

### DR153 · Release reservations when a read did not deliver

**Write boundary** — `cli/src/agent.ts`, `cli/src/core/duplicate_reads.ts`, `cli/test/repeated_calls.test.ts`. Follow DR152 and serialize with all agent.ts claims. Specify the transition from pending to reusable per invocation.

- **D311 · Medium.** At `cli/src/agent.ts:4873–4884` a thrown dispatch error left the read reserved. Retrying with a fresh call ID in the same turn returned BLOCKED after just one attempt. Returning an unsuccessful receipt correctly allowed two attempts. Release the matching reservation on exceptional exit, propagate the original error and preserve unrelated reservations. Test parallel calls and a subsequent successful retry.
- **D312 · Medium.** At `cli/src/agent.ts:4873–4875` the outer success of batch_read retained a reservation even when its only entry failed. With a binary file the second request never reached the worker. Use per-entry delivery evidence, consistent with `cli/src/core/observation_identity.ts:198–214`. Test all-failed, mixed and fully successful batches, including a transient entry failure with unchanged stats. Keep this distinct from DR145’s mutation preconditions.

### DR154 · Bound and label what the model received

**Write boundary** — `cli/src/core/{agent_support,run_turn}.ts`, `cli/test/{harness,observation_identity,repeated_calls}.test.ts`. Follow DR153. Specify budgets for displayed text, omission notices and diagnostic excerpts. Preserve full records separately where already supported.

- **D313 · Medium.** At `cli/src/core/agent_support.ts:639–663` 61 lines of 1,000 characters folded to 40,098 characters with maxChars 4,000. The multiline branch retained entire lines. Apply both limits to the final rendering, including retained diagnostics. Test 60 and 61 lines, a long tail and oversized diagnostics while preserving the short-output control at `cli/test/harness.test.ts:2964–2985`.
- **D314 · Low.** At `cli/src/core/agent_support.ts:645–647` 3,999 ASCII characters followed by 🚀 and more text left a dangling high surrogate at the default cut. Use a Unicode-safe boundary. Assert well-formed output before and after serialization at both sides of a surrogate pair.
- **D315 · Medium.** At `cli/src/core/run_turn.ts:1284–1302` command output can be shortened before delivery, but `cli/src/core/agent_support.ts:257–262,340–363` recognized only the later context-window notice. Both folded and character-clipped results counted as fully present, allowing `cli/src/agent.ts:4339` to retain the reservation after compaction. Carry explicit delivery completeness through message creation and compaction. Test both folding branches, ordinary context truncation, complete output and literal notice-like text.

## Batch 80. Protect existing installations

### DR155 · Establish ownership before replacing a version directory

**Write boundary** — `install.sh`, `cli/test/install_policy.test.ts`. Follow DR31. Specify handling for absent, managed, damaged, unmanaged and mixed-content destinations. Use local checksummed archives and disposable prefixes.

- **D316 · High.** At `install.sh:508–527,552–557,588–592` an install without force removed an existing version directory containing only a user note. A second fixture with a changed installed binary and an additional user file lost the additional file during automatic repair. Refuse unowned or ambiguous replacement and preserve untracked content. Assert exact bytes and launcher target before and after refusal, plus clean first install and verified reuse. The existing assertions at `cli/test/install_policy.test.ts:68–75` cover launcher collisions.

### DR156 · Keep the active installation recoverable during replacement

**Write boundary** — `install.sh`, `scripts/installer-smoke.sh`, `cli/test/install_policy.test.ts`. Follow DR155. Specify the durable recovery point and ownership of temporary files.

- **D317 · High.** At `install.sh:588–595,613–623` a forced reinstall deleted the working version before moving its replacement. Injecting exit 19 only on that move left bin/nexus dangling. Stage and verify on the destination filesystem, preserve a recoverable prior tree through activation and restore it on failure. Test move failure, interrupted activation, provenance write failure, retry and successful same-version repair. Check the actual launcher after each transition.

## Batch 81. Check all synchronized versions

### DR157 · Require every manifest and lockfile field

**Write boundary** — `scripts/{sync-version,check-version-only-diff}.mjs`, `cli/test/version_only_diff.test.ts`. Specify the required fields from `docs/DEVELOPMENT.md:48`. Validate both input and generated trees independently of the rewrite operation.

- **D318 · Medium.** At `scripts/sync-version.mjs:27–38` deleting cli/package.json version or the root package version under packages in the CLI lockfile returned success and reported all components synchronized. Require all expected paths, types and values. Test missing fields and parents individually, a mismatched existing version and an unchanged tree.
- **D319 · High.** At `scripts/sync-version.mjs:39–40` two spaces before the equals sign hid a stale version in either Rust file. In a disposable Git repository, both the stable checker at `scripts/check-version-only-diff.mjs:37–45` and the tagged check passed for 1.4.1 while a TOML parser read 1.4.1-rc.2 from the package. Parse the designated package and its lock entry unambiguously. Preserve unrelated bytes or refuse an unsupported edit. Repeat with comments, whitespace, missing entries and a clean promotion. Test the exact checks used at `.github/workflows/release.yml:84–99`.

### DR158 · Validate tag inputs and version syntax consistently

**Write boundary** — `scripts/sync-version.mjs`, `cli/test/version_only_diff.test.ts`. Follow DR157 and DR32. Define the supported release subset separately from general SemVer parsing.

- **D320 · Low.** At `scripts/sync-version.mjs:11–12,42–45` a trailing --tag without a value silently skipped tag validation. Require a single nonempty tag when the option appears. Test missing, repeated, mismatched and correct values plus ordinary untagged checks.
- **D321 · Medium.** At `scripts/sync-version.mjs:14–15` both 1.4.1-rc..1 and 1.4.1-rc.01 synchronized and passed checks, while 1.4.1+build.1 and 1.4.1-beta-test.1 failed. Align with the component cases at `cli/test/compatibility_components.test.ts:10–18` and the parser at `cli/src/compatibility.ts:158–169`. Reject malformed values before writing any file. Test release-policy exclusions separately and verify zero drift after valid synchronization.

## Batch 82. Bind packaging and smoke tests to the release

### DR159 · Verify source version and binary prerequisites

**Write boundary** — `scripts/{package-linux,package-macos}.sh`, `cli/test/multiplatform_packaging.test.ts`. Follow DR34 and DR158. Require the same preflight for local and workflow invocations.

- **D322 · Medium.** At `scripts/package-linux.sh:16–18,39,108,129–159` and `scripts/package-macos.sh:15–22,64,79–108` a caller-supplied tag populates all component versions. Both extracted metadata builders validated 1.4.1 against a 1.4.1-rc.2 source checkout. Check tag against synchronized source before installing dependencies and compare staged identities before archiving. Test mismatched stable and RC names on every target. The primary workflow has a separate version check.
- **D335 · Medium.** At `scripts/package-linux.sh:94–106,149–155` the ARM64 path declares glibc-2.35 while skipping the check. With simulated readelf output requiring GLIBC_2.39 the primary path exited one and the ARM64 path exited zero. Check both binaries on each target or report a separately verified minimum. Cover 2.35, 2.36 and inconclusive inspection. Require actual ARM64 evidence from the build at `.github/workflows/release.yml:131–152` before asserting the runtime floor.

### DR160 · Compare the complete reported release number

**Write boundary** — `scripts/{smoke-package,installer-smoke}.sh`, `cli/test/multiplatform_packaging.test.ts`. Follow DR159 and DR156.

- **D323 · Low.** At `scripts/smoke-package.sh:22–24` a fixture launcher reporting 1.4.1-rc.2 passed the 1.4.1 check. The same substring check appears at `scripts/installer-smoke.sh:35`. Parse the full version token while allowing build annotations from `cli/src/build_identity.ts:33–44`. Test RC versus stable, patch 1 versus 10, empty output and a valid annotated build. Keep the separate installer self-test.

## Batch 83. Align compatibility checks

### DR161 · Share platform and field validation cases

**Write boundary** — `scripts/validate_compatibility.mjs`, `cli/src/compatibility.ts`, `install.sh`, `cli/test/{compatibility_components,install_policy}.test.ts`. Follow DR156 and DR159. Run one fixture matrix through each consumer, explicitly mapping macos-arm64 to darwin and arm64.

- **D324 · Medium.** At `scripts/validate_compatibility.mjs:58–71` and `cli/src/compatibility.ts:138–154,274–278` an entry keyed linux-x86_64 with a key-derived filename but darwin and arm64 fields passed publication validation and the compatibility check for Linux. The installer at `install.sh:574–584` requires matching fields. Bind OS, architecture, key and supported archive spelling together. Test every field independently and retain valid historical names.
- **D325 · Medium.** The publisher at `scripts/validate_compatibility.mjs:25–41,61–75` accepted an empty OS, numeric libc and rc.01 individually while the updater at `cli/src/compatibility.ts:104–114,141–167` rejected each. A revision of pending passed updater validation but failed publication validation. Specify one field contract and test both directions with valid stable, RC and build metadata controls.

### DR162 · Compare every policy field except the authorized digest addition

**Write boundary** — `cli/src/compatibility.ts`, `cli/test/compatibility_components.test.ts`. Follow DR161.

- **D326 · Medium.** At `cli/src/compatibility.ts:211–226` comparison removed every platform digest from both documents. An embedded digest disagreeing with the downloaded archive and a changed secondary platform digest independently passed binding. Enforce the permitted addition described at `cli/src/upgrade.ts:1236–1259` for the selected archive only. Test absent embedded digest, matching or conflicting embedded values, unrelated changes and an incorrect detached digest.

## Batch 84. Validate post-release documentation

### DR163 · Distinguish stable and candidate releases

**Write boundary** — `scripts/check_doc_versions.mjs`, `cli/test/check_doc_versions.test.ts`. Follow DR158. Specify the transition before and after publication from `docs/RELEASE_PROCESS.md:13–21`.

- **D327 · Low.** At `scripts/check_doc_versions.mjs:20–31` removing prerelease suffixes before comparison allowed LATEST v1.4.0 with package 1.4.0-rc.1. Compare complete precedence. Test equal stable, same-core RC, next-patch RC and prior stable.
- **D328 · Low.** At `scripts/check_doc_versions.mjs:33–38,45–48` both English and Chinese stable status checks accepted a v1.4.0-rc.2 label for LATEST v1.4.0. Match the whole label. Test plain and linked text, prerelease suffixes and punctuation in both languages.

### DR164 · Verify examples and the published changelog entry

**Write boundary** — `scripts/check_doc_versions.mjs`, `cli/test/check_doc_versions.test.ts`. Follow DR163.

- **D329 · Low.** At `scripts/check_doc_versions.mjs:49–60` a stale quoted NEXUS_VERSION in quickstart and an outdated action/verify pin in README both passed. An unquoted stale action pin failed. Cover quoted shell values and the repository's two Action entry points, retaining intentional RC examples and historical documents.
- **D330 · Low.** At `scripts/check_doc_versions.mjs:62–70` a changelog containing only its title passed. Check that the latest published heading exists with a date as required by `docs/RELEASE_PROCESS.md:17–21`. Test missing, duplicate, undated and Unreleased headings and allow a newer pending entry.

## Batch 85. Preserve SBOM inputs and dependency evidence

### DR165 · Isolate generated Cargo inventories

**Write boundary** — `scripts/generate_sbom.sh`, `cli/test/security_gates.test.ts`. Run before relying on regeneration for release evidence.

- **D331 · High.** At `scripts/generate_sbom.sh:12–22` a Cargo fixture exiting 29 before producing output still caused cleanup to delete a pre-existing core/harness-core.cdx.json. Generate in a private location or protect and restore prior output. Test failure before creation, interrupted generation, two concurrent runs and a successful run with a pre-existing file. Verify exact bytes after each exit.

### DR166 · Preserve dependency relationships and deterministic identity

**Write boundary** — `scripts/generate_sbom.sh`, `cli/test/security_gates.test.ts`. Follow DR165. Exercise the production filtering and normalization code with minimal inventories, then run the actual generator and merged validation.

- **D332 · Medium.** At `scripts/generate_sbom.sh:86–95,110–128` a root and a required child with no dependency records passed the completeness check. A dangling edge was rejected. Validate the expected production connections as well as the component list. Test an omitted root, a disconnected required child and a legitimate leaf.
- **D333 · Medium.** At `scripts/generate_sbom.sh:69–75,91–108,131–139` a retained non-Cargo component lost its incoming and outgoing edges. Include every retained component reference when filtering. Verify that edges to intentionally excluded build inputs are removed while the retained graph stays intact.
- **D334 · Low.** At `scripts/generate_sbom.sh:186–197` inventories with different components and a shared build epoch received the same serial number. Derive deterministic identity from canonical inventory data and release identity. Require byte-identical repeats and distinct serials for changed dependencies built in the same second.

## Batch 86. Verify SDK reply identity and contents

### DR167 · Require confirmation of the requested session

**Write boundary** — `cli/src/{nexus_client,sidecar_client}.ts`, `cli/test/sdk1_client_resume.test.ts`. Follow DR39. Specify response correlation against `cli/src/protocol.ts:142–144` and the server's exact identity rule at `cli/src/sidecar.ts:1457–1464`.

- **D336 · High.** At `cli/src/sidecar_client.ts:262–266,397–407` and `cli/src/nexus_client.ts:219–230` resumeSession for wanted resolved after a matching request ID acknowledged session different. Continuing could send a prompt to the wrong conversation. Reject with PROTOCOL_ERROR and prevent dependent turns until session identity is established. Test missing, different, prefix-only and exactly matching session IDs.

### DR168 · Validate receipt, chain and gate payloads

**Write boundary** — `cli/src/{sidecar_client,nexus_client}.ts`, `cli/test/{sdk1_client_resume,nexus_client_turns,sidecar_client}.test.ts`. Follow DR167. Extend DR37's turn validation to the separate method replies at `cli/src/sidecar_client.ts:397–407`. Preserve additive fields on valid replies.

- **D337 · Medium.** At `cli/src/nexus_client.ts:233–245` receipt.verify.result without a verdict resolved verifyReceiptChain to undefined. Require an explicit variant and its fields from `cli/src/core/hash_chain.ts:68–74`. Cover intact, broken, unchained, absent and unknown verdicts.
- **D338 · Medium.** At `cli/src/nexus_client.ts:208–216` receipt returned an envelope containing only v, type and id. Require the sections array and section shape at `cli/src/protocol.ts:294` and `cli/src/evidence.ts:143–148`. Test valid empty sections separately from absent or malformed sections.
- **D339 · Medium.** At `cli/src/nexus_client.ts:195–206` a gate.status.result missing status resolved to undefined with the capability advertised. Require the versioned status from `cli/src/worktrunk/verification.ts:365–374`. Test a missing status, malformed validity, an unsupported schema, valid negative and positive results and concurrent inspection during a turn.

## Batch 87. Confine cancellation to the intended operation

### DR169 · Bind checkpoint choices and listeners to one prompt

**Write boundary** — `cli/src/sidecar_client.ts`, `cli/test/{sidecar_client,nexus_client_turns}.test.ts`. Follow DR168. Specify cancellation ownership for active, completed and superseded operations.

- **D340 · High.** At `cli/src/sidecar_client.ts:390–394` a checkpoint.choice.request naming a stale turn wrote a global cancel during a different prompt. Validate turn identity before cancellation. Test late, duplicate and idle requests. Retain conservative cancellation for a matching request and never select a checkpoint option automatically.
- **D341 · High.** At `cli/src/sidecar_client.ts:226–246` cleanup re-read the caller's mutable options. Replacing options.signal after sending prompt one left the original listener registered. Aborting that old signal after prompt two started sent cancel for prompt two. Capture the registered signal through cleanup and verify the active prompt before sending. Assert zero remaining listeners after success, rejection and shutdown.

### DR170 · Finish aborting an already started child

**Write boundary** — `cli/src/sidecar_client.ts`, `cli/test/sidecar_client.test.ts`. Follow DR169. Test the public low-level spawn signal separately from NexusClient.close on Node 22 and 24.

- **D342 · Medium.** At `cli/src/sidecar_client.ts:89–92,529–554` abort after hello only sent SIGTERM. A real fixture recorded SIGTERM and remained alive after 5.5 seconds. Explicit shutdown then ended it. Apply bounded shutdown to this path too, retaining the existing startup escalation. Verify normal exit, ignored TERM, simultaneous shutdown and exit before the grace deadline using only the owned PID.

## Batch 88. Settle child and pipe lifetimes separately

### DR171 · Preserve process ownership after errors

**Write boundary** — `cli/src/sidecar_client.ts`, `cli/test/{sidecar_client,nexus_client_lifecycle}.test.ts`. Follow DR170. Specify the distinction between failed spawn, failed signal and confirmed termination.

- **D343 · High.** At `cli/src/sidecar_client.ts:178–179,288–302,474–480` a simulated child error after successful creation was treated as an exit with null code and signal. Shutdown immediately resolved without sending shutdown or confirming termination. Keep ownership of a started child until termination is observed, and surface an actionable failure if it cannot be confirmed. Preserve immediate spawn failure and test late exit and repeated close.

### DR172 · Drain final replies and handle stream closure

**Write boundary** — `cli/src/sidecar_client.ts`, `cli/test/sidecar_client.test.ts`. Follow DR171. Test each event order with controlled pipes and an actual short-lived process on both Node versions.

- **D344 · Medium.** At `cli/src/sidecar_client.ts:168–174,345–351` destroying stdout without end or error left a receipt pending after close. Settle pending and future requests once output is unavailable. Cover close-only, ordinary EOF, error followed by close and a valid last line.
- **D345 · Medium.** At `cli/src/sidecar_client.ts:173–177` a stderr error escaped the client as an unhandled stream exception. Handle diagnostic pipe failures without terminating the embedder. Keep the bounded tail and verify normal protocol traffic continues when stdout remains usable.
- **D346 · Medium.** At `cli/src/sidecar_client.ts:168–179,474–480` simulated process exit before the last buffered receipt rejected the caller with CHILD_EXITED. Deliver complete buffered answers before failing any unresolved calls. Bound draining when another process holds the pipe open. Test an unterminated final line, no answer and a reply preceding exit.

## Batch 89. Finish queued work and isolate usage

### DR173 · Acknowledge every deferred message and compaction

**Write boundary** — `cli/src/sidecar.ts`, `cli/test/{sidecar_steering_diff,sidecar_compact_queue}.test.ts`. Serialize with DR39 and other sidecar writers. Specify exactly one final response for each waiting ID.

- **D347 · High.** At `cli/src/sidecar.ts:623–642,722–731,1580–1592` shutdown during a held job left two deferred follow-ups in the queue. Neither received the promised return of their text. Cancel returned both in order. Drain waiting steering on shutdown before closing the transport. Test shutdown, EOF, repeated shutdown, simultaneous cancellation and no later execution.
- **D348 · Medium.** At `cli/src/sidecar.ts:662–683,704–719` two normal compactions and one --llm request waited behind one job. A throw from the first compactNow produced an error for only the first ID and no response for the other two. The agent can rethrow at `cli/src/agent.ts:4502–4518`. Settle every coalesced ID and give the remaining group an explicit outcome. Verify success, ordinary refusal, thrown errors in either group and shutdown between groups.

### DR174 · Attribute usage to the owning turn

**Write boundary** — `cli/src/{sidecar,usage}.ts`, `cli/test/{sdk1b_turn_fields,acp_stdio}.test.ts`. Follow DR173. Specify the attribution of parallel sessions, subrequests and missing metering.

- **D349 · Medium.** At `cli/src/sidecar.ts:974–978,1002` the server slices a process-wide ledger at `cli/src/usage.ts:149–155,231–265`. With two overlapping server turns reporting 10 and 50 input tokens, the first returned 60 and both costs. The second returned 50. Multiple sessions share a process at `cli/src/acp_stdio.ts:299,413–421`. Bind usage to the owning request set. Test both finish orders, unrelated concurrent work and receipt opt-out. Verify SDK turn fields and account totals separately.

## Batch 90. Verify complete ACP replay

### DR175 · Check replay completeness before sending updates

**Write boundary** — `cli/src/{sidecar,acp_stdio,acp/mapping}.ts`, `cli/test/{acp_mapping,acp_stdio,sidecar}.test.ts`. Follow DR174 and the earlier ACP changes. Preserve the complete replay guarantee at `docs/ACP.md:69–70` and the separate bounded terminal preview. Retain existing redaction.

- **D350 · High.** At `cli/src/sidecar.ts:1543–1577,1738–1746` the page measurement and output used the same 4,000-character preview cap. A 5,003-character prompt became 4,023 characters including a notice and still reported sent 1 of 1. An 80,003-character assistant entry also passed as one shortened message. At `cli/src/acp_stdio.ts:390–397` counting messages missed lost content. Preserve complete safe content within page limits and refuse unrepresentable history before the first update. Cover long user, assistant and tool entries, multibyte text, per-page and aggregate limits.
- **D351 · Medium.** At `cli/src/sidecar.ts:1517–1533` two results for a single call passed the set-membership check. Replay at `cli/src/acp/mapping.ts:582–597` yielded both completed and failed for one tool ID. Require one matching result per invocation across page boundaries. Test duplicates, unmatched results, unresolved calls and legitimate reuse in a later exchange.

### DR176 · Preserve literal transcript content and tool outcomes

**Write boundary** — `cli/src/{sidecar,core/run_turn}.ts`, `cli/test/{sidecar,acp_mapping,acp_stdio}.test.ts`. Follow DR175 and DR154. Specify how origin and outcome survive persistence, including ambiguous older records.

- **D352 · Medium.** At `cli/src/sidecar.ts:1498–1502` a literal final line `[Git Status: literal]` disappeared from the user message. Distinguish generated context from user-authored text at `cli/src/core/run_turn.ts:295–298`. Test identical-looking user text with and without actual injected context.
- **D353 · Medium.** At `cli/src/sidecar.ts:1500–1502` a plain prompt beginning `[Operator steering guide` became steering and lost its first character because the closing delimiter was absent. Require a recorded steering origin or complete marker before stripping. Test normal messages, incomplete markers, empty payloads and actual steering.
- **D354 · Medium.** At `cli/src/sidecar.ts:1523–1525` a successful tool output beginning `Error executing sample` was replayed as failed. Preserve structured outcome when recording the result. Verify literal error-like file content, real failures, refusals, interrupted calls and historical records without structured status.

## Batch 91. Isolate provider requests

### DR177 · Give every live submission its own reservation

**Write boundary** — `cli/src/{client,usage}.ts`, `cli/test/{cloud_providers,provider_limits}.test.ts`. Follow DR06. Specify the lifetime of a reservation separately from the public request ID. Use deterministic fetch barriers, inspect admission while calls are pending and count actual dispatches.

- **D355 · High.** At `cli/src/client.ts:918–920,936–939,961–974` two overlapping calls on one client shared the current reservation list. Finishing A released B while B was still pending. Under a two-request cap the ledger admitted a third call. Release only the owner's reservations. Repeat with reversed completion, cancellation, failure, a provider-only cap and token limits. After both finish require exactly two charged requests and no pending tokens.
- **D356 · Medium.** At `cli/src/client.ts:1855–1865,2116–2126` callers can supply an ID. Two simultaneous calls with the same ID reached fetch but occupied one slot at `cli/src/usage.ts:187–202,226–233`. A third admission succeeded against two slots before either finished. Use distinct internal keys or reject concurrent reuse before dispatch. Test two client instances, sequential ID reuse and legitimate retry correlation.

### DR178 · Preserve evidence across streams and retries

**Write boundary** — `cli/src/{client,usage}.ts`, `cli/test/{cloud_providers,provider_robustness}.test.ts`. Follow DR177. Define the billable usage, submission count and final outcome independently under the request policy in `docs/CLOUD_PROVIDERS.md:226–230`.

- **D357 · Medium.** At `cli/src/client.ts:939–959,2275–2284` two overlapping streams returned distinct IDs and models. The second receipt combined 50 input tokens from B with A's response ID and model. Keep parser metadata local to each invocation through receipt publication. Verify both finish orders, missing IDs, interrupted streams and snapshot pricing against the model that answered.
- **D358 · High.** At `cli/src/client.ts:1119–1151,1942–1943,973–981` a 400 rejecting temperature led to a retry refused under a one-request limit. The resulting policy denial erased the sent attempt from accounting at `cli/src/usage.ts:118–121`. A new call reached fetch, producing two POSTs under a cap of one. Preserve each sent attempt even when a later attempt is refused. Test caps of one and two, initial denial with zero sends, reported zero cost, receipt suppression and per-provider accounting. Never infer a charge solely from a dispatch.

## Batch 92. Validate spending inputs

### DR179 · Validate configuration and numeric ranges

**Write boundary** — `cli/src/{usage,protocols/common,protocols/openai_chat}.ts`, `cli/test/{provider_limits,cloud_providers}.test.ts`, `docs/CLOUD_PROVIDERS.md`. Follow DR178. Specify accepted values for each field and keep errors scoped to the setting or usage field.

- **D359 · Medium.** At `cli/src/usage.ts:53–59,167–181` global request, token and cost settings of `ten`, `1_000` and `$1` silently became three absent limits. Apply the explicit configuration error behavior of lines 61–87 to malformed global limits. Test each independently, define blank and zero behavior, allow valid fractional USD and leave local calls unaffected.
- **D360 · Medium.** At `cli/src/protocols/common.ts:165–166` and `cli/src/protocols/openai_chat.ts:14–22` finite negative quantities pass through to `cli/src/usage.ts:121–130,193,213`. A report of −100 input, one output and −1 USD allowed 150 more tokens under a 100-token budget. Validate counts and cost before aggregation. Preserve valid fields, treat invalid fields as unknown and test zero, fractional counts, fractional USD, suppressed receipts and both scopes.

### DR180 · Preserve known usage and missing price inputs

**Write boundary** — `cli/src/{usage,protocols/openai_chat}.ts`, `cli/test/{openai_chat_characterization,provider_limits}.test.ts`. Follow DR179. Specify field presence and cumulative semantics with wire fixtures before changing the parser.

- **D361 · Medium.** At `cli/src/protocols/openai_chat.ts:151–162` a final usage update containing only two completion tokens replaced a report of ten input, one output and 0.10 USD. The ledger showed zero input and unknown cost. Merge cumulative reports by field. Require ten input, two output and 0.10 USD. Test repeated full reports, explicit zero, a usage-only trailer and a terminal stream error.
- **D362 · Medium.** At `cli/src/usage.ts:91–95,131–139,216–220` an empty usage object priced as a zero-dollar estimate for 302ai MiniMax-M1. Input alone also produced a complete estimate. Both allowed the next capped request. Require every quantity needed for the estimate or mark it unpriced and enforce the provider rule in `docs/CLOUD_PROVIDERS.md:236–240`. Test explicit zero counts, missing output, cache-only reports, reported cost and the global policy from D10.

## Batch 93. Validate model refreshes

### DR181 · Make model prices and lookup consistent

**Write boundary** — `cli/src/{core/models_snapshot,core/models_refresh,usage}.ts`, `cli/test/{models_snapshot,models_refresh,provider_limits}.test.ts`. Follow DR180. Exercise conversion, disk reload, model lookup and admission using one fixture.

- **D363 · High.** At `cli/src/core/models_snapshot.ts:98–106,137–143` a cached price with only an input rate survived validation. At `cli/src/usage.ts:91–95,216–220` two million input tokens priced at one dollar per million plus one output produced NaN and admitted another request under a one-dollar cap. Reject incomplete or invalid rates and nonfinite estimates. Check both missing fields, negative values, valid free models and fallback to known pricing or explicit refusal.
- **D364 · Medium.** At `cli/src/core/models_refresh.ts:62,121` two entries with the same model ID and conflicting costs counted as two models. At `cli/src/core/models_snapshot.ts:105–106,198–205` the last entry silently won, yielding a free model in the fixture. Define deterministic duplicate rejection. Verify both input orders, identical duplicates, distinct providers sharing an ID and agreement among listing, counts and pricing.

### DR182 · Reject unusable downloads cleanly

**Write boundary** — `cli/src/core/models_refresh.ts`, `cli/test/models_refresh.test.ts`, `docs/CLOUD_PROVIDERS.md`. Follow DR181. Use injected responses and a temporary cache. Compare prior bytes after failure and verify the next read with a fresh in-memory index.

- **D365 · Medium.** At `cli/src/core/models_refresh.ts:52–65,117–121` a provider missing its models collection passed refresh with zero models. It displaced the previously usable entry and all 34 bundled OpenAI models at `cli/src/core/models_snapshot.ts:148–155`. Reject malformed collections before replacement. Preserve the last usable cache on total failure per `docs/CLOUD_PROVIDERS.md:363–367`. Test a mixed response and distinguish a valid collection whose models are all deliberately filtered.
- **D366 · Low.** At `cli/src/core/models_refresh.ts:77–80,105–109` the declared-size rejection left a synthetic 40,000,000-byte response body's cancellation hook untouched. HTTP errors also exit before consumption. Cancel unread bodies on early rejection and preserve the original diagnostic if cleanup fails. Assert one cancellation for each refusal, including streamed overflow, and no cancellation after normal consumption.

## Batch 94. Preserve picker destinations

### DR183 · Keep provider identity and URL overrides through selection

**Write boundary** — `cli/src/{providers,model_catalog,provider_connect}.ts`, `cli/test/{provider_file,model_picker_session_endpoint,provider_connect}.test.ts`. Follow DR182. Specify identity across configuration, discovery and selection. Compare the requested URL, selected target and next mocked request. Never contact a live provider.

- **D367 · High.** At `cli/src/config.ts:348–359,459–461` an explicit base URL selected a synthetic tenant. At `cli/src/model_catalog.ts:170–183,266–269` the picker listed the built-in OpenAI endpoint instead. Selecting another model at `cli/src/provider_connect.ts:302–319` switched the target to that default. Preserve the active provider's resolved endpoint including its path. Test a flag-only compatible connection, a same-origin path override and switching to a different provider with its own settings.
- **D368 · High.** At `cli/src/providers.ts:155–162` the operator registry accepted both `session` and `appliance`. The picker emitted duplicate provider rows and selection dispatched to the local branches at `cli/src/provider_connect.ts:252–301` with no named provider. Reserve both picker IDs at registration or give local targets a separate identity. Verify explicit diagnostics, ordinary custom IDs and both built-in picker actions.

### DR184 · Display usable connections and current recent entries

**Write boundary** — `cli/src/{model_catalog,provider_cli,provider_connect}.ts`, `core/src/bin/nexus_tui/models.rs`, `cli/test/{provider_connect,provider_cli}.test.ts`. Follow DR183. Use the provider declaration contract at `docs/CLOUD_PROVIDERS.md:72–86`. Check text and live views.

- **D369 · Medium.** At `cli/src/provider_file.ts:65–66,101` a provider with explicit keyless auth has no connection methods. At `cli/src/model_catalog.ts:186–196` it was disconnected and `cli/src/provider_connect.ts:302–305` refused selection. The suggested connection menu excludes it at `core/src/bin/nexus_tui/models.rs:309–312`. Reflect usable keyless declarations in the picker and `cli/src/provider_cli.ts:378–386`. Test missing base URL, a declared keyless endpoint, compatible mode and a provider requiring a key.
- **D370 · Medium.** At `cli/src/model_catalog.ts:75–88,275–280` an appliance recent named previous survived an endpoint change whose successful list contained only chat-1. At `core/src/bin/nexus_tui/models.rs:138–150` connection alone makes it selectable. Match recent entries to the active destination and available model. Test removed models, same label on different endpoints, cached offline entries and legacy history without endpoint evidence.

## Batch 95. Align model discovery and startup

### DR185 · Validate model lists before accepting or caching them

**Write boundary** — `cli/src/{client,model_catalog,provider_connect}.ts`, `cli/test/{provider_connect,model_picker_session_endpoint}.test.ts`. Follow DR184. Specify valid empty responses per protocol separately from invalid envelopes. Use isolated storage and synthetic responses for every test.

- **D371 · High.** At `cli/src/client.ts:293–303,1425–1433` a 200 error object became an empty list. At `cli/src/provider_connect.ts:25–40` that result saved the candidate key and reported success with zero models. An unrecognized object also replaced a populated cache with an empty successful list at `cli/src/model_catalog.ts:211–219`. Reject invalid envelopes before either write. Check prior state byte-for-byte, valid empty data, native list shapes and an error alongside partial data.
- **D372 · Medium.** At `cli/src/model_catalog.ts:99–105,215–219,273–274` a cache containing a string, null and a number caused localeCompare to throw while offline. Revalidate cached entries with live-list bounds before merging. Verify one corrupt cache cannot hide healthy rows, and handle oversized lists, invalid strings, malformed JSON and a valid empty cache.
- **D373 · Medium.** At `cli/src/model_catalog.ts:139–146,211` 1,000 embedding entries consumed the entire display allowance before filtering. Setup found the following chat model at `cli/src/provider_connect.ts:121–125`, but the picker showed zero. Apply eligibility and deduplication before the display cap. Require one selectable row for that fixture and at most 1,000 rows for a larger eligible list.

### DR186 · Resolve explicit and automatic models consistently

**Write boundary** — `cli/src/{config,index,agent,doctor,model_catalog}.ts`, `cli/test/{provider_wait_resume,doctor_providers,model_picker_session_endpoint}.test.ts`. Follow DR185. Test fresh starts, restored waits and diagnostic-only runs. Capture the selected model at the first mocked submission.

- **D374 · Medium.** At `cli/src/config.ts:955–964` automatic selection chose text-embedding-3-large before chat-1. The picker excluded the embedding model. Align the defaults at `cli/src/index.ts:298–305,618–624` and `cli/src/agent.ts:4977–4997` with chat eligibility. Test an empty ID, embedding-only catalog, an ordinary first chat model and deferred detection after a provider wait.
- **D375 · High.** Source inspection at `cli/src/index.ts:298–305,618–624` found both CLI startup paths replacing an explicitly named provider model equal to the literal local-model with the first listed model. The shared helper at `cli/src/config.ts:955–957` already excludes providers. Preserve explicit provider selections. Assert no discovery for this name on a named provider, preserve ordinary explicit names and retain automatic local startup.
- **D376 · Medium.** With a named provider, no selected model and a nonempty mock list, doctor failed config.valid at `cli/src/doctor.ts:408–410` but passed model.available and promised first-model selection at lines 576–577. The client refuses an unnamed provider model at `cli/src/client.ts:901–905`. Give a consistent diagnostic. Test named, unnamed, unlisted and appliance cases in text and JSON.

## Batch 96. Keep endpoint setup reversible

### DR187 · Keep pending setup separate from the committed endpoint

**Write boundary** — `cli/src/{config,provider_connect,sidecar}.ts`, `cli/test/provider_connect.test.ts`. Follow DR184. Specify setup transitions for start, supersession, cancellation, verification and commit. Control completion order with barriers.

- **D377 · High.** At `cli/src/config.ts:60–81` and `cli/src/provider_connect.ts:72–81,124–127` committing endpoint A, preparing B and clearing B discarded A's active override. The picker returned localhost port 1234 instead of A on port 9011. Retain the last committed selection separately. Require the previous model and endpoint after cancellation or failed persistence, unchanged disk state and no effect from unrelated cancellation.
- **D378 · High.** At `cli/src/sidecar.ts:408–414` connections can overlap. At `cli/src/provider_connect.ts:58–68,118–138` delayed A replaced the newer verified B when A finally answered. Give each setup a generation and check ownership before activation and result delivery. Test both completion orders, reused request IDs, cancellation during discovery and a later committed selection.

### DR188 · Bind selection and dismissal to the verified setup

**Write boundary** — `cli/src/{provider_connect,protocol,sidecar}.ts`, `core/src/bin/nexus_tui/{models,live_state}.rs`, `cli/test/provider_connect.test.ts`. Follow DR187 and DR185. Check both halves of the sidecar protocol and run the Rust picker and live-state tests with isolated build output.

- **D379 · High.** At `cli/src/provider_connect.ts:121–127,249–265` setup verified one model named new-model. Selecting old-model then succeeded and persisted that unlisted name. The sidecar selection at `cli/src/protocol.ts:332` carries no setup identity. Bind the pending commit to the verified endpoint, request and eligible model set. Reject stale or unlisted choices before writing. Test a valid commit, replacement of the setup, a changed model list and ordinary explicit selection outside setup.
- **D380 · Medium.** Source trace through `core/src/bin/nexus_tui/models.rs:228–235` and `core/src/bin/nexus_tui/live_state.rs:961–985,998–1008,1092–1104` shows Ctrl+P replacing a provisional picker with Connect. Back opens a fresh picker without the original setup ID. Escape can no longer clear that pending override. Cancel the matching setup on exit or carry its owner across navigation. Test Ctrl+P, Back, Escape and direct Escape, including a second independent setup.

## Batch 97. End metadata work and isolate provider tests

### DR189 · Propagate caller deadlines to model requests

**Write boundary** — `cli/src/{model_catalog,doctor,client}.ts`, `cli/test/{model_picker_session_endpoint,doctor_providers}.test.ts`. Follow DR186. Inspect the signal received by fetch and the lifetime of the response body, including an abort while reading.

- **D381 · Medium.** At `cli/src/model_catalog.ts:115–133,206–219` the picker returned after a 50 ms deadline while both captured request signals remained live under the separate 15-second timeout at `cli/src/client.ts:345,360–361`. Combine caller cancellation and the picker deadline before starting each fetch. Extend `cli/test/model_picker_session_endpoint.test.ts:135–145` to verify transport cancellation and a successful concurrent source.
- **D382 · Medium.** At `cli/src/doctor.ts:487–510` the second model request received no caller signal. After a 650 ms diagnostic deadline its signal remained live and doctor reported a warning. Pass the diagnostic deadline through listModels and stop subsequent discovery when cancelled. Verify a fast probe followed by stalled headers, a stalled body, explicit abort and normal completion.

### DR190 · Make setup tests independent of the desktop session

**Write boundary** — `cli/test/provider_connect.test.ts`. Follow DR188 and DR189. Run the file on Node 22 and 24 with private temporary homes. Use deterministic keychain doubles at `cli/src/keychain.ts:38–45,104–110`. Require normal process exit.

- **D383 · Medium.** At `cli/test/provider_connect.test.ts:74–91,105–119` the fallback test assumes no available keychain. HOME isolation still allowed the inherited session bus to select libsecret at `cli/src/keychain.ts:224–233`. The helper failed with status 1. Explicitly inject and restore unavailable, successful and failing backends. Verify fallback assertions only for the intended backend and avoid touching any desktop store.
- **D384 · Medium.** At `cli/test/provider_connect.test.ts:521–532` the credential setup assertion precedes the cleanup guard. On failure the test worker still owned a listening socket after the suite printed its last case. Register teardown immediately after acquiring each server. Force setup failure in a subprocess and require an ordinary failing exit, no listening socket and no forced termination. Retain the successful verification path.

## Batch 98. Diagnose the active state store

### DR191 · Identify the store and disclose incomplete scans

**Write boundary** — `cli/src/doctor.ts`, `cli/test/{doctor,doctor_state_scan}.test.ts`, `docs/DOCTOR_TROUBLESHOOTING.md`. Follow DR190. Define scope for default, explicitly relocated and test homes. Keep diagnostics read-only and bound all scans by cancellation and time.

- **D385 · High.** With NEXUS_STATE_DIR set, `cli/src/doctor.ts:796–801` checked the selected tasks directory. Lines 857–859 and 1085–1086 scanned the default tree and reported no saved records and private permissions despite a malformed mode-0644 task in the selected store. Resolve state locations consistently with `cli/src/session.ts:70–74` and `cli/src/core/state.ts:396–401`. Test opposing healthy and damaged stores, shared roots and a relocated store outside the automatic repair boundary. Preserve separate operator configuration checks.
- **D386 · Medium.** At `cli/src/doctor.ts:884–892,929–954` a private directory chain seven levels below the state root hid a mode-0644 file. The scan reported full privacy. Traversal also silently continues after enumeration errors. Report incomplete coverage whenever work is skipped by depth or read failure. Check the boundary at depths six and seven, a controlled directory error and a fully examined tree using `cli/test/doctor_state_scan.test.ts:85–90`.
- **D387 · Medium.** At `cli/src/doctor.ts:1094–1100,1134–1147` deep mode passed a directory with 5,000 recent valid records and one older malformed record. The evidence names the cap. Both `cli/src/index.ts:965–971` and `docs/DOCTOR_TROUBLESHOOTING.md:27–35` promise all records. Stream the deep scan through bounded batches and warn on incomplete coverage. Test 5,000 and 5,001, cancellation and the normal 300-record limit.

### DR192 · Check saved conversations against loader rules

**Write boundary** — `cli/src/{doctor,doctor_message_worker,core/state}.ts`, `cli/test/doctor.test.ts`. Follow DR191. Share pure validators where possible. Compare diagnosis with a loader operating on a separate copy. Assert original records and journals remain byte-identical and no quarantine, migration or repair occurs during diagnosis.

- **D388 · High.** A real schema-2 session with its committed journal removed passed at `cli/src/doctor.ts:1113–1124`. Only the tasks directory gets journal validation. The session uses the same durable loader at `cli/src/session.ts:124–134,309–315` and `cli/src/core/state.ts:484–497`, which raised CorruptStateError. Run the missing, corrupt, future, unreadable and intact journal cases for both directories. Preserve null cursors where permitted.
- **D389 · Medium.** At `cli/src/doctor.ts:1040–1048` versions 99 and −1 with message arrays both passed as legacy records. At `cli/src/core/state.ts:466–473` the loader distinguished unsupported future state from corruption. Apply the same version rules before checking conversation layout. Include unversioned legacy records, strings, fractions and versions 1 and 2.
- **D390 · Medium.** At `cli/src/doctor.ts:1107–1117` item.json declaring a different task ID passed. Loading item raised TaskIdentityMismatchError at `cli/src/core/state.ts:750–753`. Check the filename's identity against the accepted task and session aliases. Test renamed records, a matching session alias and valid migration cases.
- **D391 · Medium.** At `cli/src/doctor.ts:1040–1048,1112–1127` a saved task with intact messages and status broken passed. At `cli/src/core/state.ts:754–755,1387–1405` it failed lifecycle validation. Surface this as a lifecycle problem. Test invalid phase status, malformed loop metadata and the independent operation lifecycle.

## Batch 99. Explain configuration accurately

### DR193 · Distinguish unusable files from missing optional files

**Write boundary** — `cli/src/{doctor,credentials}.ts`, `cli/test/{doctor,doctor_providers}.test.ts`. Follow DR192. Use empty or synthetic fixtures only. Validate structure without resolving credentials or changing the store.

- **D392 · Medium.** A mode-0700 directory named config.env passed as a private file at `cli/src/doctor.ts:1169–1183`. The actual configuration read at `cli/src/config.ts:94–100` failed with EISDIR. Check file type and readability before modes, give a manual correction and suppress chmod proposals on invalid targets. Test missing, valid private, permissive and directory cases.
- **D393 · Medium.** At `cli/src/doctor.ts:1150–1167` a private JSON object with version 99 and a providers array passed. Credential lookup at `cli/src/credentials.ts:307–322,710–714` rejected the format. Extend the JSON check to the store envelope. Verify unsupported version, array root, array providers, valid empty version 1 and absence. Report only the format error.

### DR194 · Report the source that supplied each effective value

**Write boundary** — `cli/src/{doctor,config}.ts`, `cli/test/{doctor,doctor_providers}.test.ts`. Follow DR193. Compare source labels and values in JSON and text using conflicting fixture settings.

- **D394 · Medium.** At `cli/src/doctor.ts:295–299,322–348` an ignored project NEXUS_PROVIDER was credited for an operator-selected OpenAI provider. A local model setting was credited for the cloud model selected through NEXUS_MODEL. The tenant URL appeared as derived. Capture actual precedence at `cli/src/config.ts:348–359,458–461`. Test ignored settings, CLI overrides, same-valued sources, provider-specific URLs and changes within a session. Keep secret values omitted.

## Batch 100. Honor diagnostic cancellation

### DR195 · Recognize options and reject cancelled work at entry

**Write boundary** — `cli/src/doctor.ts`, `cli/test/doctor.test.ts`. Follow DR194. Preserve legacy configuration calls and the exit contract at `cli/src/doctor.ts:1778–1783`.

- **D395 · Medium.** At `cli/src/doctor.ts:113–126,1451–1454,1530–1532` a signal-only options object was interpreted as a legacy harness configuration. A pre-aborted call returned exit 2 without a cancellation marker. Recognize signal, flags and sandboxAvailability when supplied individually. Test cancellation with and without home, expect exit 3 and preserve ordinary legacy calls.
- **D396 · Medium.** At `cli/src/doctor.ts:1417–1437,1466–1484` a recognized pre-aborted signal produced a cancelled report but one mocked fetch still started. Each check begins before cancellation wins the race. Short-circuit before dispatch. Assert zero fetches, subprocess starts and write probes for pre-cancelled runs. Preserve interruption of checks already running.

### DR196 · Let interruption end the confirmation prompt

**Write boundary** — `cli/src/index.ts`, `cli/test/doctor.test.ts`. Follow DR195. Run terminal and pipe cases on Node 22 and 24.

- **D397 · Medium.** At `cli/src/index.ts:903–908,925–939` the interrupt handler aborts the controller but interactive confirmation waits only for stdin data. A PTY child remained pending 1.5 seconds after SIGINT and exited 3 only after receiving n. Settle the prompt on abort, EOF and input error. Remove listeners, restore input state and verify no repair on cancellation, including a late affirmative answer. Retain normal confirmation and noninteractive decline.

## Batch 101. Verify each repair once

### DR197 · Avoid repeating paid probes during verification

**Write boundary** — `cli/src/doctor.ts`, `cli/test/doctor.test.ts`, `docs/DOCTOR_TROUBLESHOOTING.md`. Follow DR196. Specify one paid probe per invocation per `docs/DOCTOR_TROUBLESHOOTING.md:27–32`. Distinguish original evidence from repeated local checks.

- **D398 · High.** Combining deep diagnosis and confirmed repairs at `cli/src/index.ts:917–924` led to two mock inference POSTs. At `cli/src/doctor.ts:1690` verification inherits deep mode and submits again at lines 587–601. Reuse the original inference finding while verifying repairs locally. Test successful and failed first responses, multiple repairs, no proposals, refusal and ordinary shallow diagnosis. Check request counts and final summaries for CLI and session paths.

### DR198 · Verify the exact target and preserve uncertainty

**Write boundary** — `cli/src/doctor.ts`, `cli/test/{doctor,doctor_state_scan}.test.ts`. Follow DR197. Preserve separate evidence for the filesystem change and the subsequent check. Check text and JSON against `docs/DOCTOR_TROUBLESHOOTING.md:131–136`.

- **D399 · Medium.** At `cli/src/doctor.ts:1691–1698` a successful mode change on A inherited B's warning because both shared the same finding ID. B had legitimately changed during confirmation and was skipped. Verify by target identity. Require A applied and verified, B skipped with its own warning, in either order. Include multiple failures and a single aggregate pass.
- **D400 · Medium.** With a one-entry verification budget the scan reported partial coverage and the repair remained applied with a warning. At `cli/src/doctor.ts:1693–1698` a missing check even defaults to pass. Require affirmative target evidence before marking resolution. Report unverified or unresolved when cancellation, scan limits or check errors prevent verification. Test a partial scan missing the target, direct successful reinspection and a remaining fault on that target.

## Batch 102. Control runner recovery

### DR199 · Apply admission and pending stops before restarting jobs

**Write boundary** — `cli/src/core/job_runner.ts`, `cli/test/{runner_reboot,runner_restart_adopt,runner_lifecycle,p10_job_stop_crash_recovery}.test.ts`. Follow DR42 and DR45. Specify adoption, pending requests, capacity and retry accounting together under `docs/RUNNER.md:23,40`. Count worker starts independently of final job states.

- **D401 · High.** Three jobs lost their workers. Restarting with maxJobs set to one launched three replacements immediately. Recovery at `cli/src/core/job_runner.ts:296–297,562–591,764–770` starts attempts outside the admission loop at lines 302–317. Apply one limit across adopted, recovered and fresh work. Test a lower restart limit, already-live workers above the new limit, dated queue order and exactly one crash charge per actual restart.
- **D402 · High.** With a stop already in the inbox and the previous worker gone, startup created attempt two before the first tick processed the stop at `cli/src/core/job_runner.ts:296–304,451–461`. The job eventually cancelled. Reconcile outstanding stop requests before any replacement dispatch. Assert zero additional starts, no consumed crash allowance and a cancellation receipt. Include a surviving worker and a previously persisted STOPPING state.

### DR200 · Unwind failed runner startup

**Write boundary** — `cli/src/core/job_runner.ts`, `cli/test/runner_lifecycle.test.ts`. Follow DR199. Specify which resources belong to startup and when ownership transfers to the serving loop.

- **D403 · Medium.** At `cli/src/core/job_runner.ts:279–297,321–332` startup occurs outside the serving cleanup guard. A fixture directory at the runner metadata destination caused EISDIR and runnerAlive still returned true in the same process. Release the acquired guard and initialized resources on every failed start. Verify immediate retry after correcting the fixture, a failure during recovery and a busy second runner that leaves the incumbent alone.

## Batch 103. Preserve stop reasons and log limits

### DR201 · Persist the first stop decision

**Write boundary** — `cli/src/core/{job_runner,runner_store}.ts`, `cli/test/{runner_deadline,runner_reboot,p10_job_stop_crash_recovery,runner_store}.test.ts`. Follow DR199. Specify how existing STOPPING records without a reason are interpreted. Review persisted schema compatibility and regenerate affected contracts through the repository process.

- **D404 · Medium.** At `cli/src/core/job_runner.ts:604–607,700–704,723–731` only STOPPING survives restart. A log-limit stop became CANCELLED with STOPPED. A user stop recovered after the deadline became TIMED_OUT. Persist reason and initiation time before signaling. Require identical outcome, attempt end and receipt before and after restart for each reason, including an adopted worker.
- **D405 · Medium.** At `cli/src/core/job_runner.ts:455–460,608–610,700–706` another stop replaced the live deadline decision and restarted the grace clock. A cancelled worker then yielded STOPPED instead of DEADLINE. Make duplicate stops idempotent. Test repeated requests before and after grace expiry, one escalation at the original deadline and an ordinary initial operator stop.

### DR202 · Enforce log bounds across exits and long uptimes

**Write boundary** — `cli/src/core/job_runner.ts`, `cli/test/{runner_deadline,runner_lifecycle}.test.ts`. Follow DR201 and DR44. Specify retention and byte limits using `docs/RUNNER.md:50`.

- **D406 · Medium.** At `cli/src/core/job_runner.ts:595–607,723–770` an exited worker bypassed the size check. With a 33,554,433-byte stderr file the runner consumed a crash resume and started attempt two, then immediately stopped it for the existing oversized file. Check final size before scheduling a retry. Verify no replacement, LOG_LIMIT evidence, exactly-at-limit behavior and the case where the worker remains alive.
- **D407 · Medium.** At `cli/src/core/job_runner.ts:295,302–318,811–821` pruning runs only at startup. After advancing the clock 31 days the event log survived a tick and disappeared on restart. Schedule bounded periodic pruning. Exercise the retention boundary, active jobs, both logs, preserved records and receipts, and repeated passes without restart.

## Batch 104. Prove job completion and receipt identity

### DR203 · Bind results to the attempt and the frozen work

**Write boundary** — `cli/src/core/{job_runner,runner_store}.ts`, `cli/test/{runner_lifecycle,runner_store}.test.ts`. Follow DR202 and DR43. Use the completion contract in `docs/RUNNER.md:42`. Check a real saved operation as well as the stand-in worker.

- **D408 · Medium.** At `cli/src/core/runner_store.ts:659–670` the worker result carries operationId. At `cli/src/core/job_runner.ts:773–779` only job and attempt are matched. A result naming a different operation reached COMPLETE with an otherwise completed fixture. Reject mismatched operation evidence. Vary each identifier independently, retain the diagnostic and ensure a stale result alone cannot settle the job.
- **D409 · High.** A frozen spec required unit task. An operation with the correct operation ID but only unit other passed through OperationStore and produced a COMPLETE job and receipt. At `cli/src/core/job_runner.ts:736–747,825–827` the runner checks only the units present. Compare against required work in the frozen spec, preserving valid optional units and legitimate additional work. Test a missing, renamed or downgraded required unit, duplicate IDs and a correct completion.

### DR204 · Publish and display one consistent receipt

**Write boundary** — `cli/src/core/{job_runner,job_receipt}.ts`, `cli/src/background_cli.ts`, `cli/test/{job_receipt_schema,runner_lifecycle,background_cli}.test.ts`. Follow DR203. Preserve job and operation evidence separately when the live operation changes after completion.

- **D410 · Medium.** At `cli/src/core/job_runner.ts:736–747,794–806` the operation is loaded twice. Providing a completed unit on the first read and no record on the second produced COMPLETE with zero finished units. Build the terminal receipt from the evidence used to determine completion. Test disappearing, changed and unreadable second snapshots. Preserve an explicit missing-evidence failure on the first read.
- **D411 · High.** At `cli/src/core/job_runner.ts:184–186`, `cli/src/background_cli.ts:424–449` and `cli/src/core/job_receipt.ts:93–100`, job status JSON exited zero for a BLOCKED job with a different job's COMPLETE receipt. Removing the receipt also yielded exit zero with null evidence. Validate receipt format, version, binding and outcome for terminal jobs. Surface missing or inconsistent evidence in both CLI formats without changing stored files. Retain null receipts for active jobs and legitimate archived blocked attempts.

## Batch 105. Keep runner records readable and consistent

### DR205 · Enforce record invariants across the job's lifetime

**Write boundary** — `cli/src/core/{runner_store,job_submission,job_runner}.ts`, `cli/test/{runner_store,runner_lifecycle,background_cli}.test.ts`. Follow DR204. Specify persisted invariants for valid historical versions and update schema fixtures with the reader and writer.

- **D412 · High.** At `cli/src/core/runner_store.ts:406–456,511–524` independent field validation accepted a COMPLETE record retaining a BLOCKED outcome. The CLI displayed both with exit zero. The parser also accepted an initial attempt numbered three, a queued job with a terminal outcome and four automatic resumes against a limit of three. Validate state, outcome and attempt history together. Exercise every legal transition including reopening an adopted attempt, interruption between writes and requeueing a blocked job.
- **D413 · High.** A 63,876-byte submission with 63 long deliverable paths was accepted. Six blocked resumes grew job.json to 65,585 bytes. The writer at `cli/src/core/runner_store.ts:269–272,521–524` committed it and the reader at lines 19–26 and 233–251 refused it. Budget serialized UTF-8 bytes through the maximum retained history or use a compatible bounded history format. Verify admission before dispatch, all attempts through the allowed limit, non-ASCII paths, a terminal receipt and restart readability. Never overwrite the last readable record with an unreadable one.

### DR206 · Preserve the request disposition after durable acceptance

**Write boundary** — `cli/src/core/job_runner.ts`, `cli/test/{runner_lifecycle,p10_job_admission_crash_recovery}.test.ts`. Follow DR205 and DR42. Treat acceptance and cleanup as distinct persistence steps.

- **D414 · Medium.** At `cli/src/core/job_runner.ts:427–435,440–448,476–485` a simulated EIO removing an accepted start request wrote a refusal for that same request while the job entered STARTING with one worker. Preserve acceptance and retry cleanup without publishing a contradictory refusal. Test interruption immediately after commit, transient removal failure, request replay, a genuinely invalid request and matching start, resume and stop acknowledgments.

## Batch 106. Restore file watches after directory and resource changes

### DR207 · Make watch ownership follow the live directory tree

**Write boundary** — `cli/src/core/trigger_watch.ts`, `cli/test/trigger_watch.test.ts`. Specify which directory identities are required by all globs together. Preserve shared roots and charge each live handle once.

- **D415 · High.** At `cli/src/core/trigger_watch.ts:119–131,165–181,209–236` a handle keyed by path survives deletion of its directory. On Linux the first edit fired, deleting and recreating src left two reported watches with no error, and the second edit produced no batch. Reconcile directory identity, retire dead handles and reattach after replacement. Test actual delivery before and after repeated delete and recreate cycles with readiness barriers, plus a deterministic fake for delayed callbacks from retired handles.
- **D416 · Medium.** At `cli/src/core/trigger_watch.ts:150–184` a missing literal prefix borrows a watch on its parent. With one slot the parent kept that slot after src appeared, preventing attachment to the sole required root. Transfer the slot once the fallback becomes redundant. Test nested creation one segment at a time and retain the parent if another glob still needs it.

### DR208 · Recover incomplete watch sets

**Write boundary** — `cli/src/core/trigger_watch.ts`, `cli/src/core/trigger_firer.ts`, `cli/test/trigger_watch.test.ts`, `cli/test/trigger_firer.test.ts`. Use the existing tick for bounded retries. Expose current coverage separately from past errors.

- **D417 · Medium.** At `cli/src/core/trigger_watch.ts:120–123,171–175,269–277` the second watcher sharing one slot stayed at zero directories even after the first closed and reconciliation ran. Without a handle it cannot receive a rename to request another scan. Wake waiting watchers when capacity returns. Test two competing triggers, repeated ticks at capacity and eventual delivery after disarm without another filesystem change.
- **D418 · Medium.** At `cli/src/core/trigger_watch.ts:209–227` an injected EMFILE closed the only watcher and returned the slot. Subsequent reconciliation made no second attachment attempt. Retry transient failures with bounded backoff, update armed status at `cli/src/core/trigger_firer.ts:224–239,350–356` and clear outdated warnings after recovery. Test initial throw, asynchronous error, persistent failure and shutdown during backoff. Assert no double release or post-close attach.

## Batch 107. Match paths and batch changes by arrival

### DR209 · Specify wildcard character semantics

**Write boundary** — `cli/src/core/trigger_paths.ts`, `cli/test/trigger_paths.test.ts`. Extend the single-character and directory tests at `cli/test/trigger_paths.test.ts:16–24`.

- **D419 · Low.** At `cli/src/core/trigger_paths.ts:35–54` one question mark rejected a single supplementary Unicode character while two accepted it. A recursive wildcard also missed a directory containing a newline. Specify code points as the character unit and include line breaks in recursive directory matching. Test both examples, zero directories, literal dots and the slash boundary for single stars.

### DR210 · Preserve event timing through debounce

**Write boundary** — `cli/src/core/trigger_watch.ts`, `cli/src/core/trigger_firer.ts`, `cli/test/trigger_watch.test.ts`, `cli/test/trigger_firer.test.ts`. Pin arrival and drain behavior to `docs/TRIGGERS.md:114–118`.

- **D420 · Medium.** At `cli/src/core/trigger_watch.ts:245–261` the window uses wall time. Moving back one hour during a 50 ms window held both the original edit and a later edit until the old deadline. Measure elapsed time independently of the wall clock used for receipts. Inject both clocks and verify one flush at the elapsed boundary across forward and backward adjustments.
- **D421 · High.** At `cli/src/core/trigger_firer.ts:350–365,389–394` overlap is evaluated when the batch drains. An edit during an active job started a second job when the first completed halfway through the two-second window. Capture busy state at arrival and count the rejected edit without spending quota. Test a mixed window containing an edit during the run and another after completion. Only the latter path may reach submission. Retain the final overlap check.

## Batch 108. Count trigger outcomes before admission

### DR211 · Reconcile each attempt before deciding on the next job

**Write boundary** — `cli/src/core/trigger_firer.ts`, `cli/test/trigger_firer.test.ts`, `cli/test/trigger_runner.test.ts`. Define a durable, bounded identity for each settled attempt. Test recovery both before and after its outcome is saved. Preserve the upgrade baseline for historical jobs.

- **D422 · High.** At `cli/src/core/trigger_firer.ts:129–140,174,389–404` outcomes are collected during the five-second scan while watchers drain every tick. After two counted failures the third failed and another window drained 2.1 seconds later. Four jobs were accepted. Refresh outcomes before admission using the runner's current records. Assert three jobs, one quarantine drop and no fourth submission even when no scan is due. Keep a two-failure control.
- **D423 · Medium.** At `cli/src/core/trigger_firer.ts:505–520` the cursor skips a job once its BLOCKED outcome is counted. Resume reuses its identity at `cli/src/core/job_runner.ts:463–469`. Three simulated jobs each blocked, resumed and completed, yet the next event was quarantined. Count each new attempt once and let completion break the streak. Repeat with a restart between block and resume and ensure polling alone never increments failures.
- **D424 · High.** At `cli/src/core/trigger_firer.ts:485–519` ordering by creation time and ID puts new jobs behind the saved cursor after a clock correction. After a noon completion and a one-hour rollback, three failed jobs each survived a full scan without counting and the fourth was queued. Replay this sequence across restart and require quarantine. Cover equal timestamps with reversed ID order, retaining old outcomes without counting them twice.

### DR212 · Distinguish rate denials from unsuccessful jobs

**Write boundary** — `cli/src/core/trigger_rate_limit.ts`, `cli/test/trigger_rate_limit.test.ts`, `cli/test/trigger_firer.test.ts`, `docs/TRIGGERS.md`. Specify both thresholds and reset rules against `docs/TRIGGERS.md:184–191` before migrating persisted counts.

- **D425 · Medium.** At `cli/src/core/trigger_rate_limit.ts:182–203,275–288` both failure classes use the same counter. One failed job followed by two rate denials reported three consecutive rate violations and imposed a 15-minute quarantine. Track the streaks independently. Test mixed sequences, three of each kind, successful admission versus successful completion and snapshot restoration. Preserve active cooldowns and require an explicit migration rule for ambiguous older counters.

## Batch 109. Preserve approvals and limiter history

### DR213 · Preserve the prior approval file on failed updates

**Write boundary** — `cli/src/core/trigger_trust.ts`, `cli/src/triggers_cli.ts`, `cli/test/trigger_trust.test.ts`, `cli/test/triggers_cli.test.ts`. Specify missing, unreadable and oversized stores separately. Require byte-for-byte preservation on refusal and read-back equality on success.

- **D426 · High.** At `cli/src/core/trigger_trust.ts:63–79,113–125` a failed read returns an empty list and a problem. Approval uses that list without checking the problem. A single injected EIO opening a store containing lint left only other after approving other. Reject the update and report the read failure. Verify that revoke also reports the error, a genuine first approval still works and a retry preserves unrelated entries.
- **D427 · High.** At `cli/src/core/trigger_trust.ts:37,65,95–98` the write path omits the reader's 256 KiB limit. Adding one entry to a readable 261,960-byte fixture produced a 262,288-byte file. The next read returned zero of the prior 824 entries and a problem. Check the full encoded document including indentation and newline before replacement. Cover the exact boundary, multibyte summaries and a smaller replacement at capacity.

### DR214 · Guarantee that saved limiter state can be restored

**Write boundary** — `cli/src/core/trigger_rate_limit.ts`, `cli/src/core/trigger_state.ts`, `cli/src/core/trigger_firer.ts`, `cli/test/trigger_rate_limit.test.ts`, `cli/test/trigger_firer.test.ts`. Specify backward-compatible representation and recovery before changing the writer. Preserve live windows, active cooldowns and refusal on genuinely invalid data.

- **D428 · High.** At `cli/src/core/trigger_rate_limit.ts:149–154,244–249,433–441,463–475` two valid admissions followed by a lower daily cap of one retained both timestamps. The next denial saved a snapshot that failed restoration and required operator release even a day later. Account for historical admissions under the previous cap. Test restart before and after expiry and a later cap increase without forgetting prior use.
- **D429 · High.** At `cli/src/core/trigger_state.ts:20,137–155` the reader caps state at 4 MiB while the writer accepts larger documents. A synthetic snapshot accepted by the default limiter with 100 workspaces and 1,600 admissions each serialized to 8,356,094 bytes and failed immediate read-back. Each workspace used one trigger at 30-second intervals. Specify a storage bound consistent with both sets of windows at `cli/src/core/trigger_rate_limit.ts:400–405`. Test actual serialized bytes around the boundary, restart and operator diagnostics. Deny a firing before replacing good state if its accounting cannot be saved.

## Batch 110. Keep active records and operator requests through restart

### DR215 · Keep the history of active triggers

**Write boundary** — `cli/src/core/trigger_firer.ts`, `cli/src/core/trigger_state.ts`, `cli/test/trigger_firer.test.ts`. Coordinate with DR211 on attempt identity.

- **D430 · Medium.** At `cli/src/core/trigger_firer.ts:164–174,261–269,574–588` the first runtime record is evicted regardless of activity. With one active trigger followed by 255 revoked records, approving a second trigger dropped the first active record. Its fire count returned as zero on the next scan. Retire inactive history first and define an explicit capacity outcome if every record is live. Verify counters, last fire and outcome cursor across repeated scans and restart.

### DR216 · Acknowledge an operator request only after durable application

**Write boundary** — `cli/src/core/trigger_state.ts`, `cli/src/core/trigger_firer.ts`, `cli/src/triggers_cli.ts`, `cli/test/trigger_status_cli.test.ts`, `cli/test/trigger_firer.test.ts`. Retain the terminal confirmation in `docs/TRIGGERS.md:78`. Bind pending requests to stable identities and prevent an acknowledged request from clearing a later quarantine.

- **D431 · High.** At `cli/src/core/trigger_state.ts:175–195` and `cli/src/core/trigger_firer.ts:321–345,574–595` the runner removes requests and logs release before saving. A failed state write followed by restart restored the quarantine with no request left to retry. Test interruption before save and after save before cleanup. Require one durable effect and an accurate acknowledgement in each case.
- **D432 · Medium.** At `cli/src/core/trigger_state.ts:86–93,168–172` the release filename depends only on workspace and ID. A second ordinary release replaced a pending release that also requested a limiter unlock. Only the ordinary request was read. Preserve separately confirmed actions through either ordering, concurrent enqueue during processing and duplicate delivery.
- **D433 · Low.** At `cli/src/core/trigger_firer.ts:290,303` the recommended command `nexus triggers release --limiter` fails with a missing ID at `cli/src/triggers_cli.ts:279–284`. Show the required ID placeholder and explain both effects. Parse the printed example with a fixture ID and verify it reaches confirmation, including when the saved problem text predates the fix.

## Batch 111. Report current trigger eligibility

### DR217 · Align status output and process exit with known denials

**Write boundary** — `cli/src/triggers_cli.ts`, `cli/test/trigger_status_cli.test.ts`. Extend the named and aggregate checks against `docs/TRIGGERS.md:77`.

- **D434 · Medium.** At `cli/src/triggers_cli.ts:343–359,365–367,381–383` a trigger quarantined after three failures printed both quarantined and may run yes, then exited zero. The dry run correctly refused. Include the active quarantine in the named decision and verify the exit code during cooldown, after expiry and for operator-only release. Keep approval status independently visible.
- **D435 · Medium.** At `cli/src/triggers_cli.ts:263–276` a stored limiterProblem printed REFUSED STATE and may run no but aggregate status exited zero. Named status exited one. Propagate global refusal with and without IDs, including an empty workspace. A normal mixed listing should remain successful.

### DR218 · Separate current state from saved history

**Write boundary** — `cli/src/core/trigger_firer.ts`, `cli/src/core/trigger_trust.ts`, `cli/src/triggers_cli.ts`, `cli/test/trigger_status_cli.test.ts`. Preserve cumulative counters through shutdown.

- **D436 · Medium.** At `cli/src/core/trigger_firer.ts:215–218,253–259,599–611` closing watchers leaves stale runtime fields. After graceful close, status showed armed yes and one watched directory. Removing the spec and rescanning a running fixture left armed no with one directory still watched. Clear transient fields on disarm and persist clean shutdown. Label saved observations when liveness is unknown. Verify both paths at `cli/src/triggers_cli.ts:372–379` and confirm rearming restores the count.
- **D437 · Medium.** At `cli/src/triggers_cli.ts:352–355` and `cli/src/core/trigger_trust.ts:175–191` a missing spec loses the requested ID. After removing an approved spec and rescanning, status reported ABSENT and claimed no approval remained. Pass the ID through the lookup at `cli/src/core/trigger_spec.ts:380–387`. Expect REMOVED while approval remains and ABSENT for an unknown ID. Cover named and aggregate status.

## Batch 112. Match dry runs to runner decisions

### DR219 · Reuse the runner's admission rules without changing state

**Write boundary** — `cli/src/triggers_cli.ts`, `cli/src/core/trigger_state.ts`, `cli/src/core/trigger_rate_limit.ts`, `cli/test/trigger_status_cli.test.ts`. For every case assert identical files before and after, zero submissions and no actual quota charge under `docs/TRIGGERS.md:79`.

- **D438 · Medium.** At `cli/src/triggers_cli.ts:325–330,431–451` fire-test ignores the state read problem. With an incomplete JSON file status exited one, yet fire-test exited zero and printed WOULD FIRE. Surface the read failure and exit nonzero as the runner refuses at `cli/src/core/trigger_firer.ts:285–293`. Distinguish a missing first-run file from an unreadable existing file.
- **D439 · Medium.** At `cli/src/core/trigger_state.ts:207–225` and `cli/src/triggers_cli.ts:431–435` preview checks the trigger's usage alone. Thirty other triggers each consumed a slot in one minute. The default limiter refused lint for workspace rate limit while fire-test predicted success. Include the shared windows used at `cli/src/core/trigger_rate_limit.ts:337–352,511–518`. Compare decisions at the minute, hour and day boundaries and in a second workspace.

### DR220 · Construct the same path payload for preview and execution

**Write boundary** — `cli/src/triggers_cli.ts`, `cli/src/core/trigger_watch.ts`, `cli/test/trigger_status_cli.test.ts`. Coordinate with DR210 on batch construction.

- **D440 · Low.** At `cli/src/triggers_cli.ts:405–421` a preview kept src/z.ts followed by two copies of src/a.ts. Feeding those same changes through `cli/src/core/trigger_watch.ts:239–261` produced src/a.ts and src/z.ts once each in sorted order. Share deduplication, ordering and overflow accounting before producing the event block at `cli/src/core/trigger_run.ts:38–50`. Compare changedPaths and morePaths for repeated and out-of-order input and around the path limit.

## Batch 113. Verify operation worktree ownership

### DR221 · Limit changes to the intended integration checkout

**Write boundary** — `cli/src/core/operation_git.ts`, `cli/src/core/operation_runner.ts`, `cli/test/operation_git.test.ts`, `cli/test/operation_entry_integrity.test.ts`. Require the intended repository, linked checkout, symbolic branch and expected history before mutation. Run with and without verification commands.

- **D441 · High.** At `cli/src/core/operation_git.ts:190,429,661,693,697` repository-wide pruning extends the D175 failure to operation startup, unit preparation and cleanup. Moving an unrelated checkout temporarily left Git status functional until preparing a second unit removed the sibling's registration. Scope recovery to the recorded worktree. Verify a displaced sibling still resolves and the operation's own missing checkout remains repairable.
- **D442 · High.** At `cli/src/core/operation_git.ts:174–179,536–543,784–790,859–874,1131–1138` switching the integration checkout to another branch passed startup. Without checks the merge reported success on that other branch and historyProblems returned no problem. With a verifier the merge advanced the other branch and recovery reset the intended branch to the other branch's prior tip. Refuse before touching either ref. Compare both tips and checkout contents before and after refusal. Include detached HEAD and a correctly attached control.

### DR222 · Bind unit reuse to recorded ownership

**Write boundary** — `cli/src/core/operation_git.ts`, `cli/src/core/operation_runner.ts`, `cli/test/operation_git.test.ts`. Establish ownership before the executor receives a path at `cli/src/core/operation_runner.ts:874–884`.

- **D443 · High.** At `cli/src/core/operation_git.ts:665–676,1045–1049` a unit switched to another branch passed missingWorktrees and returned reused. The later branch check at `cli/src/core/operation_git.ts:500–501` refused integration only after edits could land there. Block dispatch on mismatch and verify zero executor calls. Preserve a dirty retry on the correct branch.
- **D444 · High.** At `cli/src/core/operation_git.ts:680–704` a pre-existing unit branch without a recorded unit or worktree was adopted by name. An unchanged new unit then integrated an unrelated file committed on that branch. Require durable ownership or allocate a fresh branch from the integration tip. Exercise an unowned branch, a recorded retry and an interrupted creation with an explicit recovery decision.

## Batch 114. Preserve local work and unit identities

### DR223 · Make file preservation independent of Git display preferences

**Write boundary** — `cli/src/core/operation_git.ts`, `cli/test/operation_git.test.ts`, `cli/test/operation_merged_checks.test.ts`. Assert file bytes and actual tree membership after every failure.

- **D445 · High.** With repository status.showUntrackedFiles set to no, a new file yielded an empty frozen path list, NO_CHANGES and no preserved-worktree warning. disposeUnit deleted it. At `cli/src/core/operation_git.ts:502–505,522–524,1035–1039,1150–1156` request explicit untracked enumeration throughout and fail closed on incomplete inspection. Freeze a new file and independently test disposal before freeze under both normal and hidden status settings.
- **D446 · High.** At `cli/src/core/operation_git.ts:859–874` a local ignored file in the integration checkout was silently replaced by an incoming tracked file at the same path. Detect ignored obstructions before merge and guard against a collision appearing during merge. Require unchanged local bytes and branch tip on refusal, plus successful integration alongside an unrelated ignored artifact.

### DR224 · Round-trip every supported work-unit ID

**Write boundary** — `cli/src/worktrunk/paths.ts`, `cli/src/core/operation_git.ts`, `cli/src/operation_cli.ts`, `cli/test/operation_cli_validate.test.ts`, `cli/test/operation_git.test.ts`. Preserve previously recorded branch names and test saved JSON reload.

- **D447 · Medium.** At `cli/src/operation_cli.ts:305–312` the IDs .docs and ui..panel validated, but `cli/src/worktrunk/paths.ts:39–42` kept dot sequences that made Git reject both generated branch names. Generate valid components with stable distinct suffixes or report unsupported IDs before creating state. Check Git ref validity, shared prefixes and the valid app.v2 control.
- **D448 · High.** At `cli/src/core/operation_git.ts:115–128,644–648,707–713` preparing the accepted ID `__proto__` created a worktree but no own entry in the unit map. Serialization lost the assignment. Use own-key storage and lookup consistently or reject unsupported IDs at intake. Test creation, persistence, resume and cleanup for this ID and ordinary names shared with object methods.

## Batch 115. Review the full candidate consistently

### DR225 · Account for the entire unit delta

**Write boundary** — `cli/src/core/operation_git.ts`, `cli/src/core/operation_runner.ts`, `cli/test/operation_git.test.ts`, `cli/test/operation_merged_checks.test.ts`. Specify the difference between an individual snapshot and the full range submitted for integration.

- **D449 · High.** At `cli/src/core/operation_git.ts:265–277,444–460` the patch starts from the final commit's parent. A committed first.txt followed by a pending second.txt produced a review of second.txt alone. Integration with that frozen identity included both files. Preserve snapshot-level evidence expected at `cli/test/operation_git.test.ts:165–182` while requiring complete coverage from the recorded unit base before acceptance at `cli/src/core/operation_runner.ts:2014–2020`. Test precommitted work, repeated freeze after edits and a net-zero change. Require explicit reconciliation for older evidence.

### DR226 · Stabilize rename evidence

**Write boundary** — `cli/src/core/operation_git.ts`, `cli/test/operation_git.test.ts`. Use consistent diff settings for initial capture, recheck and receipt generation.

- **D450 · Medium.** At `cli/src/core/operation_git.ts:273–281,455–465,909–911` a rename initially listed only next.txt. Turning off Git rename detection with the same commit produced file.txt and next.txt, changed the patch digest and caused qualityReviewDiff to reject unchanged content. Pin rename behavior for both patch and path enumeration and account for both ends of a move. Test capture and recheck with opposite local defaults and a genuine edit control.

## Batch 116. Preserve merge evidence through recovery

### DR227 · Reconstruct exact changed paths

**Write boundary** — `cli/src/core/operation_git.ts`, `cli/test/operation_git.test.ts`, `cli/test/operation_verification_recovery.test.ts`. Require accurate conflict attribution after both ordinary integration and replay.

- **D451 · Medium.** At `cli/src/core/operation_git.ts:876–879,909–911` line splitting and trimming changed four valid filenames in a successful receipt. Leading and trailing spaces disappeared and Git quoted a newline and an accented name. Use NUL-delimited output with explicit command success checks. Compare raw filenames in the frozen candidate, receipt and conflict attribution and cover a failed path query.
- **D452 · Medium.** At `cli/src/core/operation_git.ts:799–809,833–849` replay after the merge but before recording the receipt returned ALREADY_MERGED with no files. A later conflict on common.txt no longer identified the earlier unit at `cli/src/core/operation_git.ts:876–880`. Recover the proven pre-merge and merged trees or preserve pending receipt evidence. Require the same path list and conflict owner after restart, distinguish a genuinely empty change and report uncertainty when the merge boundary cannot be proven.

### DR228 · Classify Git merge errors using index evidence

**Write boundary** — `cli/src/core/operation_git.ts`, `cli/test/operation_git.test.ts`. Assert the operator can distinguish retryable infrastructure errors from file resolution work.

- **D453 · Medium.** At `cli/src/core/operation_git.ts:873–881` an existing integration index lock caused a conflict result with an empty path list and no failure reason. Check for unmerged entries and ownership of any merge in progress before attempting cleanup. Return an actionable failure for lock contention, preserve the lock and both tips, then verify retry after the fixture releases its lock. Retain a true overlapping-edit conflict as a control.

## Batch 117. Count actual test execution across commands and reports

### DR229 · Carry test intent into the operation verifier

**Write boundary** — `cli/src/core/operation_git.ts`, `cli/src/tester.ts`, `cli/test/operation_git.test.ts`, `cli/test/operation_merged_checks.test.ts`, `cli/test/tester_discovery.test.ts`. Coordinate with D127–D133. Preserve legitimate non-test checks.

- **D454 · High.** At `cli/src/core/operation_git.ts:57–60,1363–1368` recognition of a test command depends on its spelling. The discovered commands from `cli/src/tester.ts:65–67,126–130` for unittest discovery and npm with a cli prefix each produced PASSED integration receipts with one skipped test and no executed tests. An absolute Node executable did the same while bare node rejected the skipped suite. Completion accepted all three receipts. Carry explicit test intent where available and normalize supported launch forms consistently. Exercise each skipped suite, a real pass, an ordinary file check, and frozen and merged verification.

### DR230 · Aggregate heterogeneous reports

**Write boundary** — `cli/src/tester.ts`, `cli/test/verification_binding.test.ts`. Extend D130 across runner families while preserving the distinction between execution and command success.

- **D455 · Medium.** At `cli/src/tester.ts:908–929,955–964` a skipped Node spec summary takes precedence over every other reporter. Combining it with a real passing pytest summary returned false in both orders. A passing Node TAP run paired with the skipped spec report was also missed. Evaluate independent complete reports before deciding whether any test ran. Test reversed order, all skipped, all empty and a failing run that did execute tests.

## Batch 118. Run batch checks at their intended stage

### DR231 · Scope candidate checks to the source unit

**Write boundary** — `cli/src/core/quality_gate.ts`, `cli/src/core/operation_runner.ts`, `cli/src/core/operation_git.ts`, `cli/test/batch_plan_execution.test.ts`, `cli/test/quality_gate.test.ts`. Preserve the full approved manifest digest while deriving the applicable subset for each source unit.

- **D456 · High.** At `cli/src/batch_plan_execution.ts:47–50` the mapping retains unit ownership. At `cli/src/core/quality_gate.ts:112–120` and `cli/src/core/operation_runner.ts:1545–1551,1977–1981` candidate selection ignores that ownership. Parallel left and right units each wrote their own file. The left check passed on left, then the right check failed there. Right failed on the left check. Both units blocked. Use one scope rule for dispatch and evaluation. Verify disjoint parallel units and sequential dependencies, with earlier accepted checks still rerun on integration as in `cli/test/operation_merged_checks.test.ts:285–301`.

### DR232 · Distinguish final checks from intermediate obligations

**Write boundary** — `cli/src/batch_plan_execution.ts`, `cli/src/core/operation_verification.ts`, `cli/src/core/operation_runner.ts`, `cli/src/core/operation_git.ts`, `cli/src/core/operation_schema.ts`, `cli/test/batch_plan_execution.test.ts`. Specify phase identity, compatibility for saved operations and recovery before changing execution.

- **D457 · High.** The required final check promised at `cli/src/batch_plan_generation.ts:19` and `cli/src/batch_plan.ts:293–295` becomes an unscoped check at `cli/src/batch_plan_execution.ts:5–18,47–50`. Requiring both output files blocked each isolated candidate before either could integrate. The intermediate merge selector at `cli/src/core/operation_git.ts:592–596` also includes all unscoped checks. Execute final-only requirements on the complete integrated tree. Keep ordinary per-merge invariants active. Require a failing final command to block completion, a passing final result bound to the exact tip and a restart test between last merge and final verification.

## Batch 119. Preserve frozen candidate integrity and checkout ownership

### DR233 · Compare the verified files to the frozen tree

**Write boundary** — `cli/src/core/operation_git.ts`, `cli/test/operation_git.test.ts`. Coordinate with DR225–DR226. Preserve disposable execution and the existing material-input checks.

- **D458 · High.** At `cli/src/core/operation_git.ts:372–386,436–442` the candidate check compares the committed HEAD tree before and after execution. A command rewriting tracked checked.txt passed, as did a staged rename. Neither changed HEAD. Check index and tracked working-tree state against the frozen tree before and after execution. Reject both mutations and verify a read-only command passes. Specify permitted transient build output separately. Confirm the original unit checkout is untouched.

### DR234 · Clean up only the checkout created for this attempt

**Write boundary** — `cli/src/core/operation_git.ts`, `cli/src/core/operation_runner.ts`, `cli/test/operation_git.test.ts`, `cli/test/operation_verification_recovery.test.ts`. Follow DR221 for targeted cleanup. Separate setup failure from recovery of an interrupted owned checkout.

- **D459 · High.** At `cli/src/core/operation_git.ts:365–371,399–429` setup correctly rejected an existing attempt directory, then unconditional cleanup force-removed its registered worktree and unsaved notes. Track acquisition and verify identity before removal. Test a pre-existing checkout with untracked content, a failed add, replacement during a check, and normal cleanup. Preserve unrelated registrations and surface ambiguous ownership for operator inspection.

## Batch 120. Reconcile quality decisions and inspection

### DR235 · Use durable ordering for attempts and decisions

**Write boundary** — `cli/src/core/quality_gate.ts`, `cli/src/core/operation_runner.ts`, `cli/src/core/operation_runner_persistence.ts`, `cli/src/operation_cli.ts`, `cli/test/quality_gate.test.ts`, `cli/test/quality_disposition.test.ts`. Specify order at append time and preserve it when settling an existing attempt. Keep wall-clock timestamps for display.

- **D460 · High.** At `cli/src/core/quality_gate.ts:164–169,244–264` and `cli/src/core/operation_runner.ts:1549–1556` selection uses the largest start timestamp. A validated record with a pass and an appended failed retry one hour earlier on the clock remained eligible and selected the pass. With a forward-moving clock the same failed retry blocked. Require the latest durable attempt to govern eligibility. Test equal timestamps, pending and failed retries, and reload. Align reviewer selection at `cli/src/core/operation_runner.ts:222–225`.
- **D461 · High.** At `cli/src/core/quality_gate.ts:171–176,338–344` an operator reopening a finding after a one-hour rollback left the old acceptance effective. The actual status command at `cli/src/operation_cli.ts:789–793` showed UNRESOLVED after reload while evaluation remained eligible. Use one authoritative ordering rule. Exercise the public disposition writer at `cli/src/core/quality_disposition.ts:59–65` and require both views to block until a subsequent valid closing decision.

### DR236 · Show the evidence used by the quality decision

**Write boundary** — `cli/src/operation_cli.ts`, `cli/test/quality_disposition.test.ts`, `cli/test/quality_change_store.test.ts`. Exercise both text and JSON output against persisted records.

- **D462 · Medium.** At `cli/src/operation_cli.ts:795,814` a version 16 summary finding was described as impossible to disposition. The public writer had already accepted and stored a rationale, which JSON also omitted. Join legacy summaries to decisions by review and finding IDs, preserve their legacy evidence label and verify unresolved and resolved examples using `cli/test/quality_disposition.test.ts:88–95,118–125`.
- **D463 · Medium.** At `cli/src/operation_cli.ts:779–816` quality status omitted a persisted candidate check in both formats. A blocked candidate may have no merged receipt, leaving no check outcome in this view. Include bounded check identity, applicability, run status and failure detail as required by `docs/v1.3.1/CLAUDE_FEATURES_IMPLEMENTATION_PLAN.md:49`. Cover pending, unsuccessful, nonapplicable and passing checks before integration. Keep raw command output out of the summary.

## Batch 121. Preserve archive records and select committed history

### DR237 · Make archive appends recoverable

**Write boundary** — `cli/src/core/{durable_file,state}.ts`, `cli/test/{durable_private_writers,session_archive_bounds}.test.ts`. Specify the success boundary before changing the writer. Use file-specific fault injection in a child process. Coordinate with DR242.

- **D464 · High.** At `cli/src/core/durable_file.ts:213–230` and `cli/src/core/state.ts:556` a simulated short write returned eight bytes. Append reported success and sync ran, yet the reader found one damaged line and no expected compaction. Account for bytes until complete under serialization, fail on zero progress or error and prevent a commit on incomplete output. Split a multibyte character and retry a multi-message group.
- **D465 · High.** At `cli/src/core/durable_file.ts:225,272–301` appending a good group after a torn JSON fragment joined the two into one unreadable line. The new group was missing even with a full write. Preserve the old bytes and separate records before appending, or stop for explicit recovery. Test an intact last record without a newline, a damaged tail, a clean file and an empty file. Reopen and check counts and order.

### DR238 · Reconcile exported history with the saved record

**Write boundary** — `cli/src/{session_export,audit_export}.ts`, `cli/test/{session_export_escaping,audit_export}.test.ts`. Follow DR237. Compare the ordinary session export, bundled JSON, Markdown and command summary.

- **D466 · High.** At `cli/src/session_export.ts:71–78,125–127` export read the archive without the committed set supported at `cli/src/core/durable_file.ts:242–257,288–301`. One orphan message substituted for the sole missing committed group and the note claimed full history. Select by committed identity before counting, report missing groups and excluded rows and preserve legacy untagged messages. Test equal counts with different IDs and a mix of committed and abandoned groups.
- **D467 · Medium.** At `cli/src/session_export.ts:32–50,73–77,159–162` and `cli/src/audit_export.ts:398–413,818–835` a torn archive with no recorded compactions yielded one unreadable line in JSON. The note described only legacy tracking and the bundle reported no omission or warning. Surface damage independently of compaction count in all summaries per `docs/AUDIT.md:118,133`. A legacy record with no archive should retain its ordinary note.

## Batch 122. Preserve audit evidence through export and verification

### DR239 · Distinguish source health from excerpt integrity

**Write boundary** — `cli/src/{audit_export,core/audit_bundle}.ts`, `cli/test/{audit_export,audit_bundle,audit_schema}.test.ts`, `docs/AUDIT.md`. Pin `docs/AUDIT.md:37–44,129–133`. Review compatibility before changing any manifest field.

- **D468 · High.** At `cli/src/audit_export.ts:427–461` and `cli/src/core/audit_bundle.ts:427–436,997–1023` a two-record flight ending in a genuine recording gap verified as `tampered` when copied whole and `intact_unsigned` when limited to the first line. The source count survived but the gap warning vanished. Carry the observed source failure through verification or refuse an export that cannot represent it. Use the small recorder limit at `cli/src/flight.ts:232–250` and compare a healthy truncated prefix of identical length.
- **D469 · Medium.** At `cli/src/audit_export.ts:225–237,466–475,513–530` an incomplete first record disappeared from time-window selection without an omission or warning beside a valid flight. With no other candidate the result implied none started in the window. Report indeterminate selection separately from a known out-of-window timestamp. Test both cases, explicit selection and a complete first line followed by a partial tail.

### DR240 · Validate receipt inputs and preserve new chain links

**Write boundary** — `cli/src/{audit_export,security,core/state}.ts`, `cli/test/{audit_export,audit_command}.test.ts`. Use synthetic values. Keep verification of previously written evidence unchanged.

- **D470 · Medium.** At `cli/src/audit_export.ts:589–606` a one-field object with verdict `undecided` was copied as a verify receipt. It is outside `cli/src/verify_contract.ts:20–27`. Define the supported document versions and validate required fields and verdicts before inclusion. Extend `cli/test/audit_export.test.ts:530–541` with unknown and missing versions, incomplete recognized verdicts and genuine CLI results for each supported version. Preserve accepted bytes exactly.
- **D471 · Medium.** At `cli/src/security.ts:852–859` and `cli/src/core/state.ts:636–645` persistence redacts fields after computing the link. The passing characterization at `cli/test/audit_export.test.ts:646–673` records a valid three-row chain becoming broken on the second row after saving a synthetic path. Canonicalize protected fields before linking new entries, then test save, reload, export and verification twice. Keep sensitive data absent and historical broken chains detectable without re-signing them.

### DR241 · Report the publication stage accurately

**Write boundary** — `cli/src/core/audit_bundle.ts`, `cli/src/audit_export.ts`, `cli/test/{audit_bundle,audit_command}.test.ts`. Distinguish visible output from confirmed durability in both CLI formats.

- **D472 · Medium.** At `cli/src/core/audit_bundle.ts:522–537` forcing parent directory sync to return EIO after rename produced “the audit bundle was not written” although the final directory verified as `intact_unsigned`. Return a failure indicating the published path and uncertain durability. Preserve the directory for inspection. Test before rename, after rename and a retry against existing output.

## Batch 123. Account for bytes written across persistence and diagnostics

### DR242 · Complete private and exclusive writes

**Write boundary** — `cli/src/{core/durable_file,safe_fs}.ts`, `cli/test/{durable_private_writers,worktrunk_core,flight_sanitization}.test.ts`. Follow DR237. Reuse the bounded progress checks at `cli/src/core/durable_file.ts:143–147` where compatible. Keep descriptor checks, modes, append ordering and cleanup ownership.

- **D473 · Medium.** At `cli/src/core/durable_file.ts:178–206` both string and Buffer appends returned normally after writing two of six bytes. Consumers include flight records at `cli/src/flight.ts:212,247` and usage receipts at `cli/src/usage.ts:259`. Require complete encoded writes or explicit failure. Test a sliced view, Unicode, zero progress and failure after a prefix with sync enabled and disabled.
- **D474 · High.** At `cli/src/safe_fs.ts:186–198` exclusive creation returned a successful identity for two of six requested bytes. At `cli/src/worktrunk/registry.ts:159–175` that success allows a truncated replacement to displace the previous registry. Test a recoverable short write and a subsequent permanent error. Require valid complete JSON on success and intact original bytes on failure. Retain exclusive creation and identity-bound cleanup.

### DR243 · Check ignore rules and diagnostic output

**Write boundary** — `cli/src/core/{git_exclude,trace,validation_commands}.ts`, `cli/test/{git_exclude,trace,verified_task_completion}.test.ts`. Follow DR242. Convert each isolated reproduction below into a failing test before implementation, including inside the validation worker.

- **D475 · Medium.** At `cli/src/core/git_exclude.ts:50–56,155–165` a self-ignore file lacking a final newline requires a separator before the wildcard. A one-byte append can leave only the separator and still return success. Check the entire append and final effective rule. Exercise the companion exclude writer at `cli/src/core/git_exclude.ts:102–108,286–295` while preserving its best-effort policy. Verify with Git in a disposable repository and repeat to check idempotence.
- **D476 · Medium.** At `cli/src/core/validation_commands.ts:179–189,245–266` the worker charges the full slice against the retained log limit regardless of the write count. A short write loses bytes without accounting for them in truncation. Complete the slice or report a capture failure. Assert stored bytes, full-stream digest and omitted count separately below, at and above the cap.
- **D477 · Low.** At `cli/src/core/trace.ts:258–275` span export returns true after a partial JSON line. Require a complete line before success. Check partial progress, an irrecoverable failure and a subsequent valid span. Tracing must remain optional on output failure.

## Batch 124. Preserve validation output and operator intent

### DR244 · Read complete pages of validation output

**Write boundary** — `cli/src/core/validation_commands.ts`, `cli/src/slash/session_commands.ts`, `cli/test/{verified_task_completion,slash_router}.test.ts`. Follow DR243. Define a cursor over stored bytes and separate terminal state from unread output. Preserve redaction across boundaries.

- **D478 · Medium.** At `cli/src/core/validation_commands.ts:717–737,1000–1013` every four-byte page of a longer finished log returned EOF, including the first. At `cli/src/slash/session_commands.ts:171–178` polling always starts at zero and discards the next offset. Return EOF only when terminal and drained. Expose and accept the next cursor. Test two full 64 KiB pages, a final partial page and a live empty tail through the handler.
- **D479 · Medium.** At `cli/src/core/validation_commands.ts:1007–1013` and `cli/src/core/task_contract.ts:291–302` splitting a globe emoji after its first byte yielded four replacement characters across successive pages. Per-page trimming also loses separators. Preserve valid UTF-8 and line boundaries without weakening output protection. Test one-byte requests, splits inside multibyte text, whitespace-only pages and a final incomplete character. Require forward progress.

### DR245 · Keep commands and retry choices distinct

**Write boundary** — `cli/src/slash/session_commands.ts`, `cli/src/core/{validation_commands,task_contract}.ts`, `cli/test/{slash_router,verified_task_completion}.test.ts`. Serialize with DR244. Bind retry choices to an inspected prior check and repeat normal authorization.

- **D480 · Medium.** At `cli/src/slash/session_commands.ts:78,145–156` the handler changed two spaces inside a quoted printf argument to one and collapsed a newline between commands. Parse only the verb and subcommand, preserve the command remainder through planning and authorization and reject unsupported multiline input explicitly. Capture the exact value passed to the manager.
- **D481 · High.** At `cli/src/core/validation_commands.ts:431–458` and `cli/src/core/task_contract.ts:291–306,535–540,1086–1093` two distinct commands with a common long comment produced the same retained 600-byte suffix. The second reused the first unknown record. Separate execution identity from display text throughout planning, deduplication and reporting. Include effective execution context and preserve confidentiality. Test identical reruns, differing prefixes, quoted spaces and legacy records without a reliable key.
- **D482 · Medium.** At `cli/src/core/validation_commands.ts:451–474` the retry refusal tells the operator to pass allowRetryAfterUnknown or forceRerun. The sole slash invocation at `cli/src/slash/session_commands.ts:150–169,185–193` supplies neither. Provide an explicit inspected retry action with confirmation, cancellation and fresh policy checks. Verify that ordinary run remains blocked, flags never become shell text and an already running check stays unique.

## Batch 125. Reconcile validation results before claiming success

### DR246 · Require a matching, interpretable exit record

**Write boundary** — `cli/src/core/{validation_commands,objective}.ts`, `cli/test/verified_task_completion.test.ts`. Follow DR245. Compare direct polling and restart recovery using the same stored fixtures.

- **D483 · High.** At `cli/src/core/validation_commands.ts:82–93,896–924` both a complete exit record naming another check and an object containing only a zero exit code produced passed. Validate version, exact check ID, required fields and coherent terminal status before accepting evidence. Preserve unresolved outcomes on malformed data and test a genuine matching receipt plus an absent receipt while still running.
- **D484 · Medium.** At `cli/src/core/validation_commands.ts:929–934,461–474` and `cli/src/core/objective.ts:837–855` a SIGTERM receipt with null exit code, no timeout and no cancellation was classified as deterministic candidate failure. The next run was refused on that basis. Preserve the signal and classify interruption separately. Test an ordinary assertion failure, timeout, deliberate cancellation and an unexpected signal without assertion evidence.

### DR247 · Keep recovery failures visible

**Write boundary** — `cli/src/slash/session_commands.ts`, `cli/src/core/validation_commands.ts`, `cli/test/{slash_router,verified_task_completion}.test.ts`. Follow DR246. Check both JSON and text after restart.

- **D485 · High.** At `cli/src/slash/session_commands.ts:80–90` an injected recovery exception disappeared and cached passing evidence yielded a successful JSON reply with canClaimComplete true. The same catch covers save failure. Separate recovery from persistence errors, disclose stale or unsaved state and prevent an authoritative completion claim without reconciled records. Test each exception independently and successful recovery on retry.
- **D486 · Low.** At `cli/src/core/validation_commands.ts:867–885` a stored unknown check returned an empty unknown list on recovery because only newly transitioned checks enter it. At `cli/src/slash/session_commands.ts:185–191` the summary gives no distinction between new transitions and outstanding counts. Show both or explicitly label the delta and report unresolved totals. Run recovery twice with one unknown and one healthy terminal check.

## Batch 126. Bind completion to outstanding obligations

### DR248 · Preserve required checks across planning and retention

**Write boundary** — `cli/src/core/task_contract.ts`, `cli/test/verified_task_completion.test.ts`. Follow DR245. Use one satisfied feature criterion and a fresh required control check. Assert blockers and canClaimComplete after JSON round trips.

- **D487 · High.** At `cli/src/core/task_contract.ts:532–562,1125–1137` an explicit C2 followed by an automatically numbered distinct plan allocated C2 twice. One successful check then satisfied both and status became complete. Allocate an unused stable ID, reject conflicting explicit reuse and surface existing ambiguous plans. Test sparse IDs and legitimate registration of the same command.
- **D488 · High.** At `cli/src/core/task_contract.ts:1086–1093,1125–1137,1292–1307` an optional skipped record matched a required plan by command. With another required pass the report said complete despite listing the skip. Carry the plan's required status through matching and reruns. Verify optional-only plans, wrong working directories, explicit plan IDs and a fresh required rerun.
- **D489 · High.** At `cli/src/core/task_contract.ts:44,626–635,1082–1093` a required unknown check followed by 99 optional entries and a separate required pass was evicted. Completion became true. Retain unresolved obligations independently of the history cap or make overflow explicitly block completion. Test 99, 100 and 101 records including superseded attempts and more outstanding checks than the cap.

### DR249 · Align report derivation and invariant checks

**Write boundary** — `cli/src/core/task_contract.ts`, `cli/test/verified_task_completion.test.ts`. Follow DR248. Specify a single outcome table for required and optional checks.

- **D490 · Medium.** At `cli/src/core/task_contract.ts:987–989,1242–1253,1320–1339,1390` a satisfied criterion, required pass and unrelated optional failure triggered TaskCompletionInvariantError. Derivation counts the optional failure as risk but the invariant forbids all failures. Apply one policy through report construction, rendering and invariant validation. Cover optional failed, cancelled, timed out and unknown checks alongside required controls. No combination should crash reporting.

## Batch 127. Require meaningful evidence of workspace freshness

### DR250 · Reject unavailable or unusable fingerprints

**Write boundary** — `cli/src/core/{task_contract,validation_commands}.ts`, `cli/test/verified_task_completion.test.ts`. Follow DR249. Represent unavailable evidence explicitly in new and persisted records.

- **D491 · High.** At `cli/src/core/task_contract.ts:397–405,414–429,701–731` a throwing candidate tracker fell back to a hash of path and HEAD. An added working file left the fingerprint unchanged and the report complete on a second scan failure. Refuse to establish freshness from a failed scan. Cover failure at start, at reconciliation and twice, then require trustworthy revalidation before completion.
- **D492 · High.** At `cli/src/core/task_contract.ts:309–322,407–413,715–727` a directory supplied as a relevant file retained the literal not_a_file after a child changed. The report remained complete. Validate scope entries, reject unsupported types or define bounded directory fingerprints, and prevent repeated read errors from certifying freshness. Distinguish a deliberately tracked absent file from an unreadable one.
- **D493 · High.** At `cli/src/core/task_contract.ts:309–313` a real workspace file named `..inputs` was hashed as outside_workspace before and after modification. Completion remained true. At `cli/src/core/validation_commands.ts:403–424` a same-named local directory was refused as an escaped cwd. Compare whole parent path components in both checks. Retain containment checks for true parent traversal and redirected directories.

### DR251 · Use the same scope during polling and reporting

**Write boundary** — `cli/src/core/{validation_commands,task_contract}.ts`, `cli/test/verified_task_completion.test.ts`. Follow DR250. Extend the existing control at `cli/test/verified_task_completion.test.ts:277–295,385`.

- **D494 · Medium.** At `cli/src/core/validation_commands.ts:903–905,960–971` a change to an unrelated file made a scoped pass stale while ledger reconciliation at `cli/src/core/task_contract.ts:715–731` kept the same record fresh. Compare the same declared files and applicable environment inputs during execution, polling, recovery and reporting. Exercise edits inside and outside scope, a changed environment and an unscoped check.

## Batch 128. Enforce outstanding review and validation obligations

### DR252 · Keep review transitions and decision subjects accurate

**Write boundary** — `cli/src/core/task_contract.ts`, `cli/src/slash/session_commands.ts`, `cli/test/{verified_task_completion,slash_router}.test.ts`. Follow DR249. Specify the transition table before changing persisted fields. Compare command replies, stored state, rendered text and JSON after restart.

- **D495 · High.** At `cli/src/slash/session_commands.ts:115–118` and `cli/src/core/task_contract.ts:565–572,1279–1288` asking for a second review after approval returned pending while the report retained approved and complete. Start a new pending review when explicitly requested. A previous decision and timestamp must not approve the new request. Test approval, changes requested and repeated requests while pending.
- **D496 · Medium.** At `cli/src/core/task_contract.ts:574–585,1469–1471` approval without a note retained the prior changes-requested note as the approval text. Associate notes with their own decision and clear the current note when omitted. Check both transition directions, explicit replacement and historical attribution.
- **D497 · High.** At `cli/src/core/task_contract.ts:497–529` and `cli/src/slash/session_commands.ts:97–109` a decided D2 followed by an automatically numbered question returned the old D2 as newly open. The question vanished and status stayed complete. Creation also distinguishes case while resolution ignores it, so resolving A chose an earlier lowercase a. Allocate unused IDs under one comparison rule, reject ambiguous persisted IDs and preserve legitimate idempotent requests. Test sparse IDs and a genuine new decision through the slash handler.

### DR253 · Align the completion handler with the active ledger

**Write boundary** — `cli/src/core/{spine_handlers,task_contract,tool_pipeline}.ts`, `cli/test/{verified_task_completion,spine}.test.ts`. Follow DR252 and DR246. Exercise registered handlers first, then assert the turn exit at `cli/src/core/tool_pipeline.ts:1344–1362`. Keep operation-owned verification and role-specific behavior explicit.

- **D498 · High.** At `cli/src/core/spine_handlers.ts:159–203,720–729` the registered task_completed handler returned success for both pending review and changes requested. The same ledger yielded in_progress and blocked respectively. Require current approval when human review is mandatory. Test no review required, approval, reopening, requested changes and the existing open-decision refusal.
- **D499 · High.** At `cli/src/core/spine_handlers.ts:177–191` required checks that were never run, failed, cancelled, timed out or stale all permitted success on an otherwise quiet workspace. Compare `cli/src/core/task_contract.ts:1292–1339`. Reconcile planned and actual checks after any applicable verifier runs and refuse outstanding required work. Test every result with and without unrelated successful checks. Preserve the separate compiler failure case in D142.
- **D500 · Medium.** At `cli/src/core/spine_handlers.ts:179–190` an old unknown result blocked completion after a newer passing attempt for the same logical check. The report at `cli/src/core/task_contract.ts:1086–1093` said complete. Define explicit supersession after inspection and authorized retry and share it across readers. Keep uninspected uncertainty, unrelated passes and still-live attempts blocking. Test resume with both attempts retained.

## Batch 129. Preserve requirement identity and evidence

### DR254 · Reject invalid updates atomically per entry

**Write boundary** — `cli/src/core/{objective,spine_handlers}.ts`, `cli/test/{objective_continuation,si4_invariants}.test.ts`. Follow DR253. Pin the individual rejection contract at `cli/src/core/objective.ts:458–461` and checkpoint behavior at `cli/src/core/spine_handlers.ts:1143–1165`.

- **D501 · High.** At `cli/src/core/objective.ts:484–540,590–614` an entry rejected for changing operator text still advanced R1 to implemented. A new blocked item without its required note left an open M1. Validate each proposed entry before changing the ledger. Keep the valid sibling R2 transition and ensure rejected entries leave no status, metadata, timestamps, scope changes or newly allocated items. Retain explicitly documented advisory evidence separately.
- **D502 · High.** At `cli/src/core/objective.ts:504–510,529–542,588–599` changing a verified model feature to an invariant retained its general test pass. It remained verified and done without its own verifier or acceptance. Reject a change that would preserve incompatible evidence or invalidate the prior binding and reopen it. Test both hard kinds, a same-kind update and prior operator acceptance.

### DR255 · Respect the exact basis for satisfying a constraint

**Write boundary** — `cli/src/core/{objective,task_contract}.ts`, `cli/test/{si4_invariants,verified_task_completion}.test.ts`. Follow DR254 and DR251. Keep operator acceptance distinguishable from a verifier pass.

- **D503 · Medium.** At `cli/src/core/objective.ts:417–431` and `cli/src/core/task_contract.ts:1189–1206` an implemented constraint without a verifier was explicitly accepted. Open requirements became empty but the report still labeled it implemented_unverified because its evidence was model-provided. Honor the acceptance tested at `cli/test/si4_invariants.test.ts:95–110` without fabricating test evidence. Check the prior state, later withdrawal and another outstanding check.
- **D504 · High.** At `cli/src/core/task_contract.ts:736–747,1152–1162,1180–1188` a fresh check referencing R1 but running a different command preserved an invariant verified against obsolete inputs. The report credited the unrelated check and returned complete. Require a valid binding to the declared verifier and current applicable inputs for hard requirements. Test same ID with a different command, a global pass, a stale exact match and a current bound pass.

## Batch 130. Bind corrections to the right attempts

### DR256 · Scope retry history and preserve attempt identities

**Write boundary** — `cli/src/core/task_contract.ts`, `cli/test/verified_task_completion.test.ts`. Follow DR248. Separate retry accounting from the bounded display history. Inspect records after serialization and trimming.

- **D505 · Medium.** At `cli/src/core/task_contract.ts:759–768,852–855,876–883` identical failures in different working directories on one diff made the second directory's first attempt a dead end. Bind retry accounting to the logical check and execution context from DR245. Verify that independent checks retain their budgets while repeated failures in one scope still stop.
- **D506 · Medium.** At `cli/src/core/task_contract.ts:47,897–900,916–919,930–935` after 50 corrections the next two distinct checks ending in stable both received fix-51-stable. Binding by ID selects the first match. Use stable unique identifiers independent of retained length and short suffixes. Bind the later attempt after reload and verify the older one is unchanged. Detect existing ambiguous IDs.
- **D507 · High.** At `cli/src/core/task_contract.ts:916–919,1261–1267` 50 subsequent correction entries removed an unresolved environment blocker from the report. A passing unrelated check then allowed complete in the isolated ledger. A second fixture recorded the initial failure plus 50 distinct failure/pass pairs. After both caps were reached, 100 checks and 50 corrections remained, with 50 fresh passes and a complete report despite the original unresolved failure. Preserve outstanding blockers beyond the history window and coordinate with D489. Test retention limits for both histories together, successful resolution, and more unresolved blockers than fit in the display.

### DR257 · Reconcile corrections with actual reruns

**Write boundary** — `cli/src/core/{task_contract,validation_commands,tool_pipeline,spine_handlers}.ts`, `cli/test/verified_task_completion.test.ts`. Follow DR256. Extend the workflow at `cli/test/verified_task_completion.test.ts:754–823` through actual producers without a test-only manual bind.

- **D508 · High.** At `cli/src/core/task_contract.ts:924–946,1013–1022,1261–1267` binding an unrelated passing command marked the attempt resolved. The report independently checks command text without cwd. A same-command pass in another directory could clear the blocker. Require a later compatible rerun for the same subject and scope. Reject unrelated, older, stale or unrecorded passes and keep the original result intact.
- **D509 · Medium.** At `cli/src/core/task_contract.ts:592–604,897–901,1261–1267` a 458-character command was stored in full on its check and clipped to 400 characters on its correction. A recorded and bound passing rerun left a blocker whose reason said it was resolved. Use a durable identity independent of display limits. Verify normal and long commands and retain bounded output.
- **D510 · Medium.** At `cli/src/core/validation_commands.ts:974–990`, `cli/src/core/tool_pipeline.ts:1195–1201` and `cli/src/core/spine_handlers.ts:507–515` producers record failures without binding the successful rerun. A fresh pass superseded the failure in the report while the correction still said pending. Reconcile on settlement and recovery once, preserve earlier evidence and check text and JSON for successful, failed and interrupted reruns.

## Batch 131. Ask about the intended steering changes

### DR258 · Identify every explicitly targeted requirement

**Write boundary** — `cli/src/core/objective.ts`, `cli/test/{si3_steering_conflict,vc9_steering_conflict}.test.ts`. Follow DR254. Test the detected IDs, confirmation subject, stored scope changes and queued text together at `cli/src/agent.ts:2856–2866` and `cli/src/core/objective.ts:686–701`. Never infer approval.

- **D511 · Medium.** At `cli/src/core/objective.ts:635–638,643,653–662` “drop R1, R2, and R3” selected only R1 and R2. Approval left R3 open but queued the full instruction. Normalize the final conjunction without duplicating it. Test numbered nouns, commas, ampersands, completed targets, decline and approval.
- **D512 · Medium.** At `cli/src/core/objective.ts:640–659` “drop R1, keep R2 for now” and “do not skip R1, drop R2” both produced no conflict. Bind deferral and negation to the relevant clause. Require exactly R1 and R2 respectively and keep the genuine deferral and negation controls at `cli/test/si3_steering_conflict.test.ts:64–80`.

### DR259 · Distinguish quoted requests from instructions

**Write boundary** — `cli/src/core/objective.ts`, `cli/test/si3_steering_conflict.test.ts`. Follow DR258. Preserve the operator's original text for display and routing.

- **D513 · Medium.** At `cli/src/core/objective.ts:641–653` the sentence “The reviewer wrote 'drop requirement 3' and I disagree.” raised an R3 conflict. The double-quoted equivalent is already excluded at `cli/test/si3_steering_conflict.test.ts:79–81`. Recognize paired quoted examples while preserving contractions such as don't. Check straight and typographic quotes, a quoted example followed by an actual directive and existing code-block controls.

## Verification and handoff

- Follow `AGENTS.md` and [CONCURRENCY.md §§1–4](../v1.0.0/CONCURRENCY.md). Acquire the slice and applicable hot-file claims atomically, use a dedicated branch and worktree from the verified active development base, and log handoff or release. Expand braces in the write boundaries above. Request an explicit boundary change before editing other files. Respect an existing SUITE claim even for targeted tests.
- For every build, probe and test, use a new disposable HOME, XDG config, state and cache directories, a per-worktree Cargo target, and ephemeral local mock ports. Keep sandboxing enabled. Never test deletion against operator data. No live inference is required for the fixes. Any later live qualification needs the GATEWAY claim.
- From a clean snapshot of each proposed head, run the affected files, TypeScript build for TS changes, and Rust tests and lint for core changes. Example commands below assume isolation is already set. Repeat the relevant file selection for every slice.

```sh
(cd cli && node --import tsx --test test/provider_limits.test.ts test/prompt_cache.test.ts)
npm --prefix cli run build
cargo test --locked --manifest-path core/Cargo.toml --lib file_ops::
cargo clippy --locked --manifest-path core/Cargo.toml
cargo build --locked --manifest-path core/Cargo.toml --bin harness-core
```

- **Batch exit.** Each ID has a passing negative regression and positive control at the recorded head. Record failures and skips separately. Rerun affected tests after integration. Run `make test-ci` under SUITE on the final clean combined snapshot. Include Git 2.55+ coverage for the hook case skipped on the audit host. Do not count a skip as a pass.
- **Integration.** When authorized, require current-head CodeRabbit review with written dispositions, successful `test-matrix (22)`, `test-matrix (24)` and `linux-x86_64` checks on the current merge candidate, then serialized merge and fresh target CI. A changed head needs review and checks again. Push, merge, tagging and publishing remain owner-controlled.
- **Closure.** Report all 513 IDs individually. Recheck user-facing behavior on the exact packaged CLI and Rust worker before claiming installed acceptance. Report test-only changes and scorer validation separately. Keep outstanding qualification, unavailable historical evidence and release decisions visible.
