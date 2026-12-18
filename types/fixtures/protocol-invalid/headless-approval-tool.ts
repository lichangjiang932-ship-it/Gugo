import { resolveHeadlessApprovalDecision } from '../../../server/services/headlessApprovalChannel.js'
resolveHeadlessApprovalDecision({ event: { payload: { toolName: 42 } } })
