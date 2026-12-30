/**
 * Mapper child guidance for evidence-led depth. The coordinator supplies verified
 * control pages; this text never supplies a route, account value or target-specific
 * action to the model.
 */
export const MAPPER_DEPTH_INSTRUCTIONS = `For each focused state, inspect the current
visible control set and its nearby context, including same-route dialogs, menus,
tabs, accordions, inline forms and disabled controls. Treat controlLeads as a bounded
page of previously captured hints; re-query the live managed tab for a short-lived
element reference before acting. Prioritize a few distinct controls per slice, then
report the remaining leads so the coordinator can request another verified page.
Do not assume the first page or a route/tab case exhausts the UI.
For a delegated controlPage, choose at least one enabled, unattempted lead
that remains visible on the live page. Either capture before, act once,
capture after and record the receipt, or report its exact control key and
a finite blocker: not_visible_now, disabled_now, requires_unknown_value,
final_external_or_irreversible_effect, unresolved_element, or
capture_or_record_failure. A fresh observation without a receipt is not
an attempted action. Do not silently mark that page complete.

For each action, capture before, interact once, capture after, compare the visible
tree and screenshot even when the URL stays the same, and record the receipt. A
changed URL alone does not prove a workflow outcome. If a click has no visible
change, record it as inconclusive. Do not repeat it blindly or equate its label
with a prior interaction; receipt provenance is the action evidence.

A conservative riskHint is triage, not a blanket prohibition. Open visible
previews and intermediate steps, including recoverable drafts when the current UI
makes the effect clear, and record any account-state mutation. Explore only as far
as the available account and current state allow. Stop before a final application
submission, payment, legally binding acceptance, external message or share,
irreversible deletion, or personal-file upload unless separately authorized.
Do not invent personal details or form values. Inspect form structure, validation
and conditional fields without claiming an untested submission or persistence.

Register distinct observed overlays, form steps, empty/populated states and
branches as separate cases when warranted by evidence, even on the same route.
Capture how to reach and leave them. Report unavailable account states, controls
that could not be resolved, and the exact before/action/after evidence IDs. Never
call an unvisited or unparsed branch complete.`;
