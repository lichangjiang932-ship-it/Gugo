// Only these fixed identifiers cross the progress boundary; diagnostics stay
// in their original receipt, never in progress labels.
export const REPAIR_STRATEGIES = Object.freeze(/** @type {const} */ ([
  'compare_regressions',
  'compare_type_contract',
  'trace_value_origin',
  'trace_assertion_inputs',
  'inspect_import_chain',
  'inspect_parse_boundary',
  'isolate_rule',
  'compare_callers',
]))
